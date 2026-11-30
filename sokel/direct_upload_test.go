// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

package sokel

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
)

func TestDirectFileUploadSendsOnlyMetadataThroughNATS(t *testing.T) {
	for _, method := range []string{http.MethodPut, http.MethodPost} {
		t.Run(method, func(t *testing.T) {
			bucket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != method || r.Header.Get("Authorization") != "" {
					t.Error("request must use the grant without a platform token")
				}
				var body io.Reader = r.Body
				if method == http.MethodPost {
					if r.FormValue("token") != "scoped-token" || r.FormValue("key") != "obj" {
						t.Error("form grant fields missing")
					}
					part, header, err := r.FormFile("file")
					if err != nil {
						t.Error(err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					defer part.Close()
					if header.Header.Get("Content-Type") != "application/pdf" {
						t.Error("MIME missing from file part")
					}
					body = part
				} else if r.ContentLength != 6 || r.Header.Get("If-None-Match") != "*" {
					t.Error("signed PUT headers missing")
				}
				payload, err := io.ReadAll(body)
				if err != nil || string(payload) != "report" {
					t.Errorf("bucket got %q: %v", payload, err)
				}
			}))
			defer bucket.Close()
			var actions []string
			client := natsFiles{directUpload: true, token: "plugin-token", req: func(subject string, data []byte, _ time.Duration) (*nats.Msg, error) {
				var frame map[string]any
				if err := json.Unmarshal(data, &frame); err != nil {
					t.Fatal(err)
				}
				if subject != "sokel.file.put" || frame["data"] != nil || frame["ticket"] != "call-ticket" || frame["token"] != "plugin-token" {
					t.Fatalf("unexpected NATS frame: %s %v", subject, frame)
				}
				action, _ := frame["action"].(string)
				actions = append(actions, action)
				if action == "prepare" {
					grant := uploadGrant{
						Direct: true, UploadID: "f_test", URL: bucket.URL, Method: method, ExpiresAt: time.Now().Add(time.Minute),
						Headers: map[string]string{"Content-Type": "application/pdf"},
					}
					if method == http.MethodPut {
						grant.Headers["If-None-Match"] = "*"
					} else {
						grant.Fields = map[string]string{"key": "obj", "token": "scoped-token"}
					}
					response, err := json.Marshal(grant)
					return &nats.Msg{Data: response}, err
				}
				return &nats.Msg{Data: []byte(`{"file":{"id":"f_test"}}`)}, nil
			}}
			f, err := client.storeReader(withFileTicket(context.Background(), "call-ticket"), "report.pdf", "application/pdf", strings.NewReader("report"))
			if err != nil || f == nil || f.ID != "f_test" || !reflect.DeepEqual(actions, []string{"prepare", "complete"}) {
				t.Fatalf("upload returned %+v, %v; actions %v", f, err, actions)
			}
		})
	}
}
