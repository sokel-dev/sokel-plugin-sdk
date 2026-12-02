// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

package sokel

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPlatformRedirectOrigin(t *testing.T) {
	initial, err := http.NewRequest(http.MethodGet, "https://platform.example/api/v1/connect-info", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name, target string
		allowed      bool
	}{
		{"same origin", "https://PLATFORM.example:443/canonical", true},
		{"explicit default port", "https://platform.example:0443/canonical", true},
		{"scheme", "http://platform.example/canonical", false},
		{"port", "https://platform.example:444/canonical", false},
		{"host", "https://edge.platform.example/canonical", false},
		{"URL credentials", "https://fixture@platform.example/canonical", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, test.target, nil)
			if err != nil {
				t.Fatal(err)
			}
			err = platformRedirect(req, []*http.Request{initial})
			if test.allowed && err != nil {
				t.Fatal(err)
			}
			if !test.allowed && !errors.Is(err, errPlatformRedirectOrigin) {
				t.Fatalf("expected origin rejection, got %v", err)
			}
		})
	}
	if err := platformRedirect(initial, make([]*http.Request, 10)); err == nil || !strings.Contains(err.Error(), "10 redirects") {
		t.Fatalf("expected redirect limit, got %v", err)
	}
}

func TestPlatformDiscoveryAndEnrollmentFollowSameOriginRedirects(t *testing.T) {
	t.Setenv("SOKEL_BROKER_NETWORK", "public")
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token" {
			http.Error(w, "missing fixture authorization", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/api/v1/connect-info":
			http.Redirect(w, r, "/discovery", http.StatusFound)
		case "/api/v1/plugins/enroll":
			http.Redirect(w, r, "/enrollment", http.StatusTemporaryRedirect)
		case "/discovery":
			if r.Method != http.MethodGet {
				http.Error(w, "expected GET", http.StatusMethodNotAllowed)
				return
			}
			_, _ = w.Write([]byte(`{"nats":{"url":"tls://broker.example:4222"}}`))
		case "/enrollment":
			var body map[string]string
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&body) != nil || body["plugin"] != "fixture" {
				http.Error(w, "expected enrollment POST", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"token":"enrolled","nats":{"url":"tls://broker.example:4222"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(s.Close)

	if a, err := discoverAccess(s.URL, "test-token"); err != nil || a.URL != "tls://broker.example:4222" {
		t.Fatalf("discovery through the canonical path failed: %q, %v", a.URL, err)
	}
	if a, err := enrollAccess(s.URL, "test-token", "fixture"); err != nil || a.Token != "enrolled" {
		t.Fatalf("enrollment through the canonical path failed: %v", err)
	}
}
