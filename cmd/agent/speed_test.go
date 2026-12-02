package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"link-observatory/internal/protocol"
)

func TestIPerfUsesReceiverForUDP(t *testing.T) {
	payload := `{"end":{"sum":{"bits_per_second":20000000,"jitter_ms":0,"lost_percent":0},"sum_received":
		{"bits_per_second":18000000,"jitter_ms":0.62,"lost_percent":10}}}`
	got, err := decodeIPerf([]byte(payload), "reverse", true, "", nil)
	want := protocol.SpeedResult{Direction: "reverse", BitsPerSecond: 18000000, JitterMS: 0.62, LostPercent: 10}
	if err != nil || got != want {
		t.Fatalf("got %+v, %v, want %+v", got, err, want)
	}
	legacy := `{"end":{"sum":{"bits_per_second":18000000,"jitter_ms":0.62,"lost_percent":10}}}`
	got, err = decodeIPerf([]byte(legacy), "reverse", true, "", nil)
	if err != nil || got != want {
		t.Fatalf("legacy result %+v, %v, want %+v", got, err, want)
	}
	if _, err := decodeIPerf([]byte(`{"error":"connection refused"}`), "forward", true, "", nil); err == nil {
		t.Fatal("expected iperf3 failure to be reported")
	}
}

func TestBrowserSpeedRejectsUnboundRequests(t *testing.T) {
	speed := &browserSpeed{origin: "https://monitor.example.com", token: "secret", data: []byte("abcd"), active: make(chan struct{}, 1)}
	check := func(method, path, origin, token string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, protocol.SpeedHTTPPath+path, strings.NewReader("12345"))
		req.Header.Set("Origin", origin)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Access-Control-Request-Method", http.MethodGet)
		req.Header.Set("X-Speed-Bytes", "5")
		reply := httptest.NewRecorder()
		speed.ServeHTTP(reply, req)
		if reply.Code != want {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, reply.Code, want, reply.Body)
		}
		return reply
	}
	check(http.MethodGet, "download", "https://another.example.com", speed.token, http.StatusForbidden)
	check(http.MethodGet, "download", speed.origin, "bad", http.StatusUnauthorized)
	if reply := check(http.MethodOptions, "download", speed.origin, "", http.StatusNoContent); reply.Header().Get("Access-Control-Allow-Origin") != speed.origin {
		t.Fatal("configured origin did not receive preflight permission")
	}
	if reply := check(http.MethodGet, "download", speed.origin, speed.token, http.StatusOK); reply.Body.String() != "abcda" {
		t.Fatalf("download body mismatch: %s", reply.Body)
	}
	check(http.MethodPost, "upload", speed.origin, speed.token, http.StatusNoContent)
	speed.up = speedByteQuota
	check(http.MethodPost, "upload", speed.origin, speed.token, http.StatusTooManyRequests)
}
