// Copyright 2026 The Sokel Authors
// SPDX-License-Identifier: Apache-2.0

package sokel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"time"

	"github.com/nats-io/nats.go"
)

type uploadGrant struct {
	Direct    bool              `json:"direct"`
	UploadID  string            `json:"uploadId"`
	URL       string            `json:"url"`
	Method    string            `json:"method"`
	Headers   map[string]string `json:"headers"`
	Fields    map[string]string `json:"fields"`
	ExpiresAt time.Time         `json:"expiresAt"`
}

func directUploadSize(r io.Reader) int64 {
	switch src := r.(type) {
	case interface{ Len() int }:
		return int64(src.Len())
	case *os.File:
		info, err := src.Stat()
		if err == nil && info.Mode().IsRegular() {
			pos, err := src.Seek(0, io.SeekCurrent)
			if err == nil {
				return info.Size() - pos
			}
		}
	}
	return 0
}

func (n natsFiles) tryDirectUpload(ctx context.Context, name, mime string, size int64, src io.Reader) (*File, error) {
	frame := map[string]any{
		"action": "prepare", "name": name, "mime": mime, "size": size, "token": n.token, "ticket": fileTicketOf(ctx),
	}
	var grant uploadGrant
	if err := n.uploadMetadata(frame, &grant); errors.Is(err, nats.ErrNoResponders) {
		return nil, nil
	} else if err != nil {
		return nil, fmt.Errorf("prepare direct upload: %w", err)
	}
	if !grant.Direct {
		return nil, nil
	}
	if err := grant.send(ctx, src, size); err != nil {
		return nil, err
	}
	var result struct {
		File *File `json:"file"`
	}
	if err := n.uploadMetadata(map[string]any{
		"action": "complete", "upload_id": grant.UploadID, "token": n.token, "ticket": fileTicketOf(ctx),
	}, &result); err != nil {
		return nil, fmt.Errorf("complete direct upload: %w", err)
	}
	if result.File == nil {
		return nil, errors.New("the platform returned no file reference")
	}
	return result.File, nil
}

func (n natsFiles) uploadMetadata(frame map[string]any, out any) error {
	data, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	msg, err := n.request("sokel.file.put", data, 30*time.Second)
	if err != nil {
		return err
	}
	var result struct{ Error string }
	if err := json.Unmarshal(msg.Data, &result); err != nil {
		return err
	}
	if result.Error != "" {
		return errors.New(result.Error)
	}
	return json.Unmarshal(msg.Data, out)
}

func (g uploadGrant) send(ctx context.Context, src io.Reader, size int64) error {
	if g.UploadID == "" || g.ExpiresAt.IsZero() || (g.Method != http.MethodPut && g.Method != http.MethodPost) {
		return errors.New("invalid direct upload grant")
	}
	ctx, cancel := context.WithDeadline(ctx, g.ExpiresAt)
	defer cancel()
	body := io.LimitReader(src, size)
	contentType := ""
	if g.Method == http.MethodPost {
		var form bytes.Buffer
		w := multipart.NewWriter(&form)
		for key, value := range g.Fields {
			if err := w.WriteField(key, value); err != nil {
				return err
			}
		}
		mime := g.Headers["Content-Type"]
		if mime == "" {
			mime = "application/octet-stream"
		}
		if _, err := w.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="file"; filename="upload"`},
			"Content-Type":        {mime},
		}); err != nil {
			return err
		}
		split := form.Len()
		if err := w.Close(); err != nil {
			return err
		}
		contentType = w.FormDataContentType()
		body = io.MultiReader(bytes.NewReader(form.Bytes()[:split]), body, bytes.NewReader(form.Bytes()[split:]))
		size += int64(form.Len())
	}
	req, err := http.NewRequestWithContext(ctx, g.Method, g.URL, body)
	if err != nil || (req.URL.Scheme != "http" && req.URL.Scheme != "https") || req.URL.User != nil {
		return errors.New("invalid direct upload URL")
	}
	for key, value := range g.Headers {
		req.Header.Set(key, value)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	req.ContentLength = size
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		// url.Error includes the signature. Only return its underlying cause.
		var requestErr *url.Error
		if errors.As(err, &requestErr) {
			err = requestErr.Err
		}
		return fmt.Errorf("direct upload request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("direct upload rejected by storage: HTTP %d", resp.StatusCode)
	}
	return nil
}
