package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"link-observatory/internal/protocol"
)

const maxSpeedBody = protocol.BrowserRequestMiB << 20

type browserSpeed struct {
	origin, token   string
	data            []byte
	active          chan struct{}
	mu              sync.Mutex
	pings, down, up int
	quota           int
	uploadBytes     *atomic.Int64
}

func (run *speedRun) serveBrowser(ctx context.Context) error {
	listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(protocol.SpeedHTTPPort)))
	if err != nil {
		return fmt.Errorf("无法监听浏览器测速端口：%w", err)
	}
	defer listener.Close()
	test := &browserSpeed{
		origin: run.job.Origin, token: run.job.BrowserToken,
		data: make([]byte, 32<<10), active: make(chan struct{}, min(protocol.MaxBrowserStreams, max(1, run.job.BrowserStreams))),
		quota:       protocol.SupportedBrowserQuota(run.job.BrowserQuotaMiB) << 20,
		uploadBytes: &run.uploadBytes,
	}
	rand.Read(test.data)
	server := &http.Server{
		Handler: test, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 10 * time.Second,
		BaseContext:    func(net.Listener) context.Context { return ctx },
		MaxHeaderBytes: 4096,
	}
	stop := context.AfterFunc(ctx, func() { _ = server.Close() })
	defer stop()
	run.set(protocol.SpeedReady, nil, nil)
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (test *browserSpeed) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if origin != "" && origin != test.origin {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return
	}
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Vary", "Origin")
	if origin == test.origin {
		w.Header().Set("Access-Control-Allow-Origin", origin)
	}
	method := ""
	switch r.URL.Path {
	case protocol.SpeedHTTPPath + "ping", protocol.SpeedHTTPPath + "download":
		method = http.MethodGet
	case protocol.SpeedHTTPPath + "upload":
		method = http.MethodPost
	default:
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodOptions && origin == test.origin && r.Header.Get("Access-Control-Request-Method") == method {
		w.Header().Set("Access-Control-Allow-Methods", method)
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Speed-Bytes")
		w.Header().Set("Access-Control-Max-Age", "60")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != method {
		w.Header().Set("Allow", method)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+test.token)) != 1 {
		http.Error(w, "invalid speed session", http.StatusUnauthorized)
		return
	}
	select {
	case test.active <- struct{}{}:
		defer func() { <-test.active }()
	default:
		http.Error(w, "speed session is busy", http.StatusTooManyRequests)
		return
	}

	switch r.URL.Path {
	case protocol.SpeedHTTPPath + "ping":
		test.mu.Lock()
		test.pings++
		pings := test.pings
		test.mu.Unlock()
		if pings > 8 {
			http.Error(w, "ping quota reached", http.StatusTooManyRequests)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	case protocol.SpeedHTTPPath + "download":
		size, err := strconv.Atoi(r.Header.Get("X-Speed-Bytes"))
		if err != nil || size < 1 || size > maxSpeedBody {
			http.Error(w, "invalid download size", http.StatusBadRequest)
			return
		}
		if !test.reserve(&test.down, size) {
			http.Error(w, "download quota reached", http.StatusTooManyRequests)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(size))
		for remaining := size; remaining > 0; {
			n, err := w.Write(test.data[:min(remaining, len(test.data))])
			if err != nil {
				return
			}
			remaining -= n
		}
	case protocol.SpeedHTTPPath + "upload":
		if r.ContentLength < 1 || r.ContentLength > maxSpeedBody {
			http.Error(w, "invalid upload size", http.StatusBadRequest)
			return
		}
		if !test.reserve(&test.up, int(r.ContentLength)) {
			http.Error(w, "upload quota reached", http.StatusTooManyRequests)
			return
		}
		destination := io.Discard
		if test.uploadBytes != nil && r.URL.Query().Get("measure") == "1" {
			destination = speedUploadWriter{test.uploadBytes}
		}
		n, err := io.Copy(destination, http.MaxBytesReader(w, r.Body, maxSpeedBody))
		if err != nil || n != r.ContentLength {
			http.Error(w, "incomplete upload", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

type speedUploadWriter struct{ bytes *atomic.Int64 }

func (writer speedUploadWriter) Write(data []byte) (int, error) {
	writer.bytes.Add(int64(len(data)))
	return len(data), nil
}

func (test *browserSpeed) reserve(used *int, bytes int) bool {
	test.mu.Lock()
	defer test.mu.Unlock()
	if *used+bytes > test.quota {
		return false
	}
	*used += bytes
	return true
}
