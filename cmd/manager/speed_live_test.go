package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"link-observatory/internal/protocol"
)

func TestSpeedLiveRequiresSessionAndStreamsBoundListenerReports(t *testing.T) {
	const jobID = "manual-speed"
	s := &server{
		sessions: map[string]time.Time{"admin": time.Now().Add(time.Hour)},
		state: diskState{
			Nodes: map[string]nodeRecord{"probe": {ID: "probe", Credential: digest("probe-key")}},
			RouteRunners: map[string]nodeRecord{
				"runner": {ID: "runner", ReturnTarget: "target", Credential: digest("runner-key")},
			},
			Targets: map[string]targetRecord{"target": {
				Target: protocol.Target{ID: "target", IP: "192.0.2.1"}, ReturnRunner: "runner",
			}},
		},
		speedTask: speedTask{
			SpeedJob: protocol.SpeedJob{ID: jobID, Mode: protocol.SpeedServer, Address: "192.0.2.1"},
			TargetID: "target", runnerID: "runner", Status: protocol.SpeedReady, ExpiresAt: time.Now().Add(time.Minute),
		},
	}
	peer := httptest.NewUnstartedServer(s.routes())
	s.cfg.publicURL = "https://" + peer.Listener.Addr().String()
	s.cfg.cookieSecure = true
	peer.StartTLS()
	t.Cleanup(peer.Close)
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	dial := func(origin, cookie, id string) (*websocket.Conn, *http.Response, error) {
		headers := http.Header{"Origin": {origin}, "Cookie": {adminCookie + "=" + cookie}}
		return websocket.Dial(ctx, "wss://"+peer.Listener.Addr().String()+speedLivePath+"?id="+id, &websocket.DialOptions{
			HTTPClient: peer.Client(), HTTPHeader: headers,
		})
	}
	for _, tt := range []struct {
		origin, cookie, id string
		status             int
	}{
		{s.cfg.publicURL, "invalid", jobID, http.StatusUnauthorized},
		{"https://other.example.com", "admin", jobID, http.StatusForbidden},
		{"", "admin", jobID, http.StatusForbidden},
		{s.cfg.publicURL, "admin", "other-job", http.StatusNotFound},
	} {
		conn, response, err := dial(tt.origin, tt.cookie, tt.id)
		if conn != nil {
			_ = conn.CloseNow()
		}
		if err == nil || response == nil || response.StatusCode != tt.status {
			t.Fatalf("expected status %d, got %v: %v", tt.status, response, err)
		}
	}
	conn, _, err := dial(s.cfg.publicURL, "admin", jobID)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	report := protocol.SpeedServerReport{Reverse: protocol.SpeedServerSample{
		Status: protocol.SpeedRunning, Protocol: "tcp", BitsPerSecond: 150e6, ElapsedSeconds: 1,
	}}
	poll := func(node string) {
		t.Helper()
		req := scheduleRequest(t, http.MethodPost, protocol.SpeedPollPath, protocol.SpeedPoll{
			ID: jobID, Status: protocol.SpeedReady, ServerReport: &report, IPerf: true,
		})
		req.Header.Set("X-Node-ID", node)
		req.Header.Set("Authorization", "Bearer "+node+"-key")
		reply := httptest.NewRecorder()
		s.pollSpeed(reply, req)
		if reply.Code != http.StatusOK {
			t.Fatalf("agent poll failed: %s", reply.Body)
		}
	}
	poll("probe")
	if result, _ := s.speedLiveReport("admin", jobID); result != nil {
		t.Fatal("a probe published metrics to a manual listener session")
	}
	poll("runner")
	var live speedServerView
	if err := wsjson.Read(ctx, conn, &live); err != nil || live.Sequence != 1 || live.SpeedServerReport != report {
		t.Fatalf("missing WSS update: %+v, %v", live, err)
	}
	poll("runner")
	report.Reverse.Status, report.Reverse.ElapsedSeconds = protocol.SpeedDone, 0
	poll("runner")
	live = speedServerView{}
	if err := wsjson.Read(ctx, conn, &live); err != nil || live.Sequence != 2 || live.SpeedServerReport != report {
		t.Fatalf("missing WSS average: %+v, %v", live, err)
	}
	reply := adminTestRequest(t, s, http.MethodGet, "/api/admin/speed", nil, http.StatusOK)
	var fallback speedView
	if err := json.Unmarshal(reply.Body.Bytes(), &fallback); err != nil || fallback.Task == nil ||
		fallback.Task.ServerReport == nil || *fallback.Task.ServerReport != live {
		t.Fatalf("HTTP fallback differs from WSS: %s, %v", reply.Body, err)
	}
	page := httptest.NewRecorder()
	s.routes().ServeHTTP(page, httptest.NewRequest(http.MethodGet, "/", nil))
	if !strings.Contains(page.Header().Get("Content-Security-Policy"), "wss://"+peer.Listener.Addr().String()+speedLivePath) {
		t.Fatal("console CSP lacks the WSS endpoint")
	}
	adminTestRequest(t, s, http.MethodPost, "/api/admin/logout", nil, http.StatusNoContent)
	if _, _, err := conn.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("logout did not close the connection: %v", err)
	}
}
