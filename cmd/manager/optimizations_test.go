package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"link-observatory/internal/protocol"
)

func TestDeleteNodeCleansRouteSeries(t *testing.T) {
	s := newPasswordTestServer(t)
	s.sessions["admin"] = time.Now().Add(time.Hour)
	jobA := protocol.RouteJob{TargetID: "t1", ProbeID: "probe-a", Direction: protocol.RouteOut, Family: 4}
	jobB := protocol.RouteJob{TargetID: "t1", ProbeID: "probe-b", Direction: protocol.RouteOut, Family: 4}
	s.state.Nodes["probe-a"] = nodeRecord{ID: "probe-a", Name: "A"}
	s.state.Nodes["probe-b"] = nodeRecord{ID: "probe-b", Name: "B"}
	s.state.Routes = map[string]routeSeries{
		routeKey(jobA): {Latest: protocol.RouteResult{Job: jobA}},
		routeKey(jobB): {Latest: protocol.RouteResult{Job: jobB}},
	}
	s.state.ManualResults = map[string]manualRouteResult{
		routeKey(jobA): {Result: protocol.RouteResult{Job: jobA}},
		routeKey(jobB): {Result: protocol.RouteResult{Job: jobB}},
	}

	req := httptest.NewRequest(http.MethodDelete, "/api/admin/nodes/probe-a", nil)
	req.Header.Set("Origin", s.cfg.publicURL)
	req.AddCookie(s.cookie("admin", 60))
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, req)
	passwordStatus(t, w, http.StatusNoContent)

	if _, exists := s.state.Routes[routeKey(jobA)]; exists {
		t.Fatal("deleted probe route series remained in state")
	}
	if _, exists := s.state.ManualResults[routeKey(jobA)]; exists {
		t.Fatal("deleted probe manual route result remained in state")
	}
	if _, exists := s.state.Routes[routeKey(jobB)]; !exists {
		t.Fatal("unrelated probe route series was removed")
	}
}

func TestTrustedProxyClientIPAndRateLimitIsolation(t *testing.T) {
	t.Setenv("ADMIN_PASSWORD", "test")
	t.Setenv("PUBLIC_URL", "https://monitor.example.com")
	t.Setenv("TRUSTED_PROXY_CIDRS", "127.0.0.1/32, ::1, 10.0.0.0/8")
	cfg, err := loadSettings()
	if err != nil {
		t.Fatalf("loadSettings failed: %v", err)
	}
	if len(cfg.trustedProxies) != 3 {
		t.Fatalf("trustedProxies = %d, want 3", len(cfg.trustedProxies))
	}

	t.Setenv("TRUSTED_PROXY_CIDRS", "not-a-cidr")
	if _, err := loadSettings(); err == nil {
		t.Fatal("expected invalid TRUSTED_PROXY_CIDRS to fail")
	}

	s := newPasswordTestServer(t)
	s.cfg.trustedProxies = cfg.trustedProxies

	// Spoofed left-side XFF entry must be ignored in favor of the rightmost untrusted hop.
	req := httptest.NewRequest(http.MethodPost, "/api/admin/login", nil)
	req.RemoteAddr = "127.0.0.1:43210"
	req.Header.Set("X-Forwarded-For", "1.1.1.1, 203.0.113.9, 10.1.2.3")
	if got := s.clientIP(req); got != "203.0.113.9" {
		t.Fatalf("clientIP = %q, want 203.0.113.9", got)
	}

	// Untrusted peer cannot spoof client IP via XFF.
	direct := httptest.NewRequest(http.MethodPost, "/api/admin/login", nil)
	direct.RemoteAddr = "198.51.100.7:54321"
	direct.Header.Set("X-Forwarded-For", "203.0.113.9")
	if got := s.clientIP(direct); got != "198.51.100.7" {
		t.Fatalf("untrusted clientIP = %q, want 198.51.100.7", got)
	}

	// Exhaust login failures for one proxied client and verify a second client can still log in.
	routes := s.routes()
	for range 12 {
		attempt := httptest.NewRequest(http.MethodPost, "/api/admin/login", strings.NewReader(`{"password":"wrong"}`))
		attempt.Header.Set("Content-Type", "application/json")
		attempt.Header.Set("Origin", s.cfg.publicURL)
		attempt.RemoteAddr = "127.0.0.1:40000"
		attempt.Header.Set("X-Forwarded-For", "203.0.113.10")
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, attempt)
		passwordStatus(t, w, http.StatusUnauthorized)
	}
	blocked := httptest.NewRequest(http.MethodPost, "/api/admin/login", strings.NewReader(`{"password":"`+bootstrapPassword+`"}`))
	blocked.Header.Set("Content-Type", "application/json")
	blocked.Header.Set("Origin", s.cfg.publicURL)
	blocked.RemoteAddr = "127.0.0.1:40001"
	blocked.Header.Set("X-Forwarded-For", "203.0.113.10")
	w := httptest.NewRecorder()
	routes.ServeHTTP(w, blocked)
	passwordStatus(t, w, http.StatusTooManyRequests)

	other := httptest.NewRequest(http.MethodPost, "/api/admin/login", strings.NewReader(`{"password":"`+bootstrapPassword+`"}`))
	other.Header.Set("Content-Type", "application/json")
	other.Header.Set("Origin", s.cfg.publicURL)
	other.RemoteAddr = "127.0.0.1:40002"
	other.Header.Set("X-Forwarded-For", "203.0.113.20")
	w = httptest.NewRecorder()
	routes.ServeHTTP(w, other)
	passwordStatus(t, w, http.StatusNoContent)
}

func TestStaticAssetETagAndAPINoStore(t *testing.T) {
	s := newPasswordTestServer(t)
	routes := s.routes()

	first := httptest.NewRecorder()
	routes.ServeHTTP(first, httptest.NewRequest(http.MethodGet, "/styles.css", nil))
	passwordStatus(t, first, http.StatusOK)
	etag := first.Header().Get("ETag")
	if etag == "" || first.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("unexpected static cache headers: ETag=%q Cache-Control=%q", etag, first.Header().Get("Cache-Control"))
	}

	revalidated := httptest.NewRequest(http.MethodGet, "/styles.css", nil)
	revalidated.Header.Set("If-None-Match", etag)
	second := httptest.NewRecorder()
	routes.ServeHTTP(second, revalidated)
	passwordStatus(t, second, http.StatusNotModified)
	if second.Body.Len() != 0 {
		t.Fatalf("304 response unexpectedly included %d bytes", second.Body.Len())
	}

	rootResp := httptest.NewRecorder()
	routes.ServeHTTP(rootResp, httptest.NewRequest(http.MethodGet, "/", nil))
	passwordStatus(t, rootResp, http.StatusOK)
	if rootResp.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("root Cache-Control = %q, want no-store", rootResp.Header().Get("Cache-Control"))
	}
}

func TestDebouncedPersisterFlushesAndAvoidsStaleOverwrite(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "state.json")
	state, err := loadState(filename, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	s := &server{
		state: state, filename: filename,
		persistCh: make(chan struct{}, 1), persistDebounce: 15 * time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		s.persistLoop(ctx)
		close(done)
	}()

	s.mu.Lock()
	next := s.state
	next.ProbeIntervalSeconds = 120
	if err := s.commitDirty(next); err != nil {
		s.mu.Unlock()
		t.Fatal(err)
	}
	// A newer synchronous write should advance writtenGen and not be reverted.
	newer := s.state
	newer.ProbeIntervalSeconds = 180
	if err := s.persistSync(newer); err != nil {
		s.mu.Unlock()
		t.Fatal(err)
	}
	// Queue another async update and verify graceful shutdown flushes it.
	final := s.state
	final.ProbeIntervalSeconds = 240
	if err := s.commitDirty(final); err != nil {
		s.mu.Unlock()
		t.Fatal(err)
	}
	s.mu.Unlock()

	cancel()
	<-done
	s.flushDirty()

	reloaded, err := loadState(filename, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.ProbeIntervalSeconds != 240 {
		t.Fatalf("persisted ProbeIntervalSeconds = %d, want 240", reloaded.ProbeIntervalSeconds)
	}
}

func TestAdminStateIncludesTargetRunnerStatus(t *testing.T) {
	s := newPasswordTestServer(t)
	now := time.Now().UTC()
	s.sessions["admin"] = now.Add(time.Hour)
	sha := strings.Repeat("b", 64)
	s.resolveLatestInstaller = func(context.Context) (installerRelease, error) {
		return installerRelease{URL: officialReleaseDownloadPrefix + "v2.3.0", SHA256: sha, validUntil: now.Add(time.Minute)}, nil
	}

	s.state.RouteRunners = map[string]nodeRecord{
		"ret-online": {
			ID: "ret-online", ReturnTarget: "t-online", Credential: digest("cred-online-12345678901234567890"),
			Version: "v2.2.6", LastSeen: now.Unix(), RouteReady: true, ManagedUpdates: true,
		},
		"ret-offline": {
			ID: "ret-offline", ReturnTarget: "t-offline", Credential: digest("cred-offline-1234567890123456789"),
			Version: "v2.3.0", LastSeen: now.Add(-10 * time.Minute).Unix(), RouteReady: true,
		},
	}
	s.state.Targets = map[string]targetRecord{
		"t-online":  {Target: protocol.Target{ID: "t-online", Name: "Online", IP: "192.0.2.1", Port: 443}, ReturnRunner: "ret-online"},
		"t-offline": {Target: protocol.Target{ID: "t-offline", Name: "Offline", IP: "192.0.2.2", Port: 443}, ReturnRunner: "ret-offline"},
		"t-pending": {Target: protocol.Target{ID: "t-pending", Name: "Pending", IP: "192.0.2.3", Port: 443}},
	}

	req := httptest.NewRequest(http.MethodGet, "/api/admin/state?probe_version=1", nil)
	req.AddCookie(s.cookie("admin", 60))
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, req)
	passwordStatus(t, w, http.StatusOK)

	var resp struct {
		Latest  string `json:"latest_probe_version"`
		Targets []struct {
			ID                    string `json:"id"`
			Runner                string `json:"runner"`
			RunnerVersion         string `json:"runner_version"`
			RunnerUpdateAvailable bool   `json:"runner_update_available"`
		} `json:"targets"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Latest != "v2.3.0" {
		t.Fatalf("latest_probe_version = %q, want v2.3.0", resp.Latest)
	}
	byID := make(map[string]struct {
		runner string
		ver    string
		avail  bool
	}, len(resp.Targets))
	for _, item := range resp.Targets {
		byID[item.ID] = struct {
			runner string
			ver    string
			avail  bool
		}{item.Runner, item.RunnerVersion, item.RunnerUpdateAvailable}
	}
	if got := byID["t-online"]; got.runner != "online" || got.ver != "v2.2.6" || !got.avail {
		t.Fatalf("t-online runner view = %+v", got)
	}
	if got := byID["t-offline"]; got.runner != "offline" || got.ver != "v2.3.0" || got.avail {
		t.Fatalf("t-offline runner view = %+v", got)
	}
	if got := byID["t-pending"]; got.runner != "pending" || got.ver != "" || got.avail {
		t.Fatalf("t-pending runner view = %+v", got)
	}
}
