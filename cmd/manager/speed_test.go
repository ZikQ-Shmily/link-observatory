package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"link-observatory/internal/protocol"
)

func TestSpeedJobsUseBoundRunnerAndSelectedProbe(t *testing.T) {
	const targetID = "target"
	probe := nodeRecord{ID: "probe", Name: "探针", Credential: digest("probe-key")}
	other := nodeRecord{ID: "other", Credential: digest("other-key")}
	runner := nodeRecord{ID: "return", Credential: digest("return-key"), ReturnTarget: targetID}
	s := &server{
		cfg:      settings{publicURL: "https://monitor.example.com", cookieSecure: true},
		sessions: map[string]time.Time{"admin": time.Now().Add(time.Hour)},
		state: diskState{
			Nodes:        map[string]nodeRecord{probe.ID: probe, other.ID: other},
			RouteRunners: map[string]nodeRecord{runner.ID: runner},
			Targets: map[string]targetRecord{targetID: {
				Target:       protocol.Target{ID: targetID, Name: "测试目标", IP: "speed.example.com", Port: 443},
				ReturnRunner: runner.ID,
				Speed:        speedSettings{BrowserOrigin: "https://speed.example.com", Port: 5202},
			}},
		},
	}
	poll := func(id string, report protocol.SpeedPoll) *protocol.SpeedJob {
		t.Helper()
		report.IPerf = true
		req := scheduleRequest(t, http.MethodPost, protocol.SpeedPollPath, report)
		req.Header.Set("X-Node-ID", id)
		req.Header.Set("Authorization", "Bearer "+id+"-key")
		reply := httptest.NewRecorder()
		s.routes().ServeHTTP(reply, req)
		var job *protocol.SpeedJob
		if reply.Code != http.StatusOK || json.Unmarshal(reply.Body.Bytes(), &job) != nil {
			t.Fatalf("poll %s: %d %s", id, reply.Code, reply.Body)
		}
		return job
	}
	poll(runner.ID, protocol.SpeedPoll{})
	poll(probe.ID, protocol.SpeedPoll{})
	start := func(mode string, want int, browserSeconds, streams int) *protocol.SpeedJob {
		t.Helper()
		reply := adminTestRequest(t, s, http.MethodPost, "/api/admin/speed/jobs", map[string]any{
			"mode": mode, "target_id": targetID, "probe_id": probe.ID, "browser_seconds": browserSeconds, "browser_streams": streams,
			"options": protocol.SpeedOptions{Protocol: "udp", Direction: "both", Seconds: 5, UDPMbps: 20, Streams: streams},
		}, want)
		var job protocol.SpeedJob
		if err := json.Unmarshal(reply.Body.Bytes(), &job); err != nil {
			t.Fatal(err)
		}
		return &job
	}
	start(protocol.SpeedProbe, http.StatusConflict, 0, 4)
	poll(probe.ID, protocol.SpeedPoll{IPerfMaxStreams: protocol.MaxIPerfStreams})
	job := start(protocol.SpeedProbe, http.StatusAccepted, 0, 4)
	start(protocol.SpeedServer, http.StatusConflict, 0, 0)
	if poll(probe.ID, protocol.SpeedPoll{}) != nil {
		t.Fatal("the probe received a test before the server was ready")
	}
	listener := poll(runner.ID, protocol.SpeedPoll{})
	if listener == nil || listener.ID != job.ID || listener.Role != "listener" || listener.Port != 5202 {
		t.Fatalf("unexpected listener job: %+v", listener)
	}
	poll(runner.ID, protocol.SpeedPoll{ID: job.ID, Status: protocol.SpeedReady})
	if poll(other.ID, protocol.SpeedPoll{}) != nil {
		t.Fatal("an unselected probe received the job")
	}
	client := poll(probe.ID, protocol.SpeedPoll{})
	if client == nil || client.Role != "client" || client.Options != job.Options || client.Options.StreamCount() != 4 || client.Address != "speed.example.com" {
		t.Fatalf("unexpected client job: %+v", client)
	}
	progress := &protocol.SpeedProgress{Direction: "forward", BitsPerSecond: 18e6, ElapsedSeconds: 1}
	poll(probe.ID, protocol.SpeedPoll{ID: job.ID, Status: protocol.SpeedRunning, Progress: progress})
	if s.speedTask.Progress == nil || *s.speedTask.Progress != *progress || s.speedTask.Status != protocol.SpeedRunning {
		t.Fatalf("missing live probe speed: %+v", s.speedTask)
	}
	results := []protocol.SpeedResult{
		{Direction: "forward", BitsPerSecond: 18e6, LostPercent: 4, JitterMS: 0.4},
		{Direction: "reverse", BitsPerSecond: 19e6, JitterMS: 0.2},
	}
	poll(probe.ID, protocol.SpeedPoll{ID: job.ID, Status: protocol.SpeedDone, Results: results})
	if s.speedTask.Status != protocol.SpeedDone || s.speedTask.Progress != nil || s.speedTask.Results[0] != results[0] || poll(runner.ID, protocol.SpeedPoll{}) != nil {
		t.Fatalf("finished job did not release listener: %+v", s.speedTask)
	}

	browser := start(protocol.SpeedBrowser, http.StatusAccepted, 20, 4)
	browserListener := poll(runner.ID, protocol.SpeedPoll{})
	report := protocol.SpeedPoll{ID: browser.ID, Status: protocol.SpeedReady, BrowserUploadBytes: 300}
	poll(other.ID, report)
	if s.speedTask.BrowserUploadBytes != 0 {
		t.Fatal("another node supplied upload progress")
	}
	poll(runner.ID, report)
	report.BrowserUploadBytes = 100
	poll(runner.ID, report)
	report.BrowserUploadBytes = int64(browser.BrowserQuotaMiB)<<20 + 1
	poll(runner.ID, report)
	reply := adminTestRequest(t, s, http.MethodGet, "/api/admin/speed", nil, http.StatusOK)
	var browserView speedView
	if err := json.Unmarshal(reply.Body.Bytes(), &browserView); err != nil || browserView.Task == nil || browserView.Task.BrowserUploadBytes != 300 {
		t.Fatalf("did not retain the latest valid upload count: %s, %v", reply.Body, err)
	}
	if len(browser.BrowserToken) != 64 || strings.Contains(reply.Body.String(), browser.BrowserToken) ||
		browserListener == nil || browserListener.BrowserToken != browser.BrowserToken || browserListener.Origin != s.cfg.publicURL ||
		browser.BrowserQuotaMiB != protocol.BrowserLegacyQuotaMiB || browserListener.BrowserQuotaMiB != browser.BrowserQuotaMiB ||
		browser.BrowserStreams != protocol.BrowserLegacyStreams || browserListener.BrowserStreams != browser.BrowserStreams {
		t.Fatal("browser token was not scoped to the requesting session and bound listener")
	}
	adminTestRequest(t, s, http.MethodDelete, "/api/admin/speed/jobs/"+browser.ID, nil, http.StatusNoContent)
	if poll(runner.ID, protocol.SpeedPoll{}) != nil || s.speedTask.Status != protocol.SpeedStopped {
		t.Fatal("stopping the task did not revoke its listener")
	}

	start(protocol.SpeedBrowser, http.StatusBadRequest, 30, 1)
	start(protocol.SpeedBrowser, http.StatusBadRequest, 20, 8)
	for _, panel := range []struct{ seconds, quota int }{{5, 128}, {10, 256}, {20, 512}} {
		capable := protocol.SpeedPoll{BrowserMaxMiB: protocol.BrowserMaxQuotaMiB, BrowserMaxStreams: protocol.MaxBrowserStreams}
		poll(runner.ID, capable)
		job := start(protocol.SpeedBrowser, http.StatusAccepted, panel.seconds, 4)
		listener := poll(runner.ID, capable)
		if job.BrowserQuotaMiB != panel.quota || listener == nil || listener.BrowserQuotaMiB != panel.quota || listener.BrowserStreams != 4 {
			t.Fatalf("incorrect quota for %d seconds: admin=%+v listener=%+v", panel.seconds, job, listener)
		}
		adminTestRequest(t, s, http.MethodDelete, "/api/admin/speed/jobs/"+job.ID, nil, http.StatusNoContent)
	}
}

func TestSpeedTaskAcceptsPartialClientResults(t *testing.T) {
	result := protocol.SpeedResult{Direction: "reverse", BitsPerSecond: 20e6}
	report := protocol.SpeedPoll{Status: protocol.SpeedFailed, Results: []protocol.SpeedResult{result}, Error: "探针 → 服务器未完成。"}
	task := speedTask{
		SpeedJob: protocol.SpeedJob{Options: protocol.SpeedOptions{Direction: "both"}},
		Status:   protocol.SpeedRunning,
	}
	task.acceptPoll("client", report)
	if task.Status != protocol.SpeedFailed || len(task.Results) != 1 || task.Results[0] != result || task.Error != report.Error {
		t.Fatalf("partial result lost: %+v", task)
	}
	if validSpeedResults("both", report.Results, true) ||
		validSpeedResults("forward", report.Results, false) ||
		validSpeedResults("both", []protocol.SpeedResult{result, result}, false) {
		t.Fatal("accepted incomplete, unrelated, or duplicate directions")
	}
}
