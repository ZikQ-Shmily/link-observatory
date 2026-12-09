package main

import (
	"context"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"link-observatory/internal/protocol"
)

const speedLivePath = "/api/admin/speed/live"

type speedServerView struct {
	protocol.SpeedServerReport
	Sequence uint64 `json:"sequence"`
}

func (task *speedTask) updateSpeedServerReport(report *protocol.SpeedServerReport) {
	if report == nil || !validSpeedServerSample(report.Forward) || !validSpeedServerSample(report.Reverse) {
		return
	}
	var sequence uint64 = 1
	if previous := task.ServerReport; previous != nil {
		if previous.SpeedServerReport == *report {
			return
		}
		sequence = previous.Sequence + 1
	}
	task.ServerReport = &speedServerView{SpeedServerReport: *report, Sequence: sequence}
}

func validSpeedServerSample(sample protocol.SpeedServerSample) bool {
	if sample == (protocol.SpeedServerSample{}) {
		return true
	}
	return (sample.Protocol == "tcp" || sample.Protocol == "udp") &&
		(sample.Status == protocol.SpeedRunning || sample.Status == protocol.SpeedDone || sample.Status == protocol.SpeedFailed) &&
		sample.BitsPerSecond >= 0 && sample.ElapsedSeconds >= 0 && sample.ElapsedSeconds <= 305
}

func (s *server) speedLiveReport(session, id string) (*speedServerView, int) {
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.sessions[session].After(now) {
		return nil, http.StatusUnauthorized
	}
	s.reconcileSpeed(now)
	task := &s.speedTask
	if id == "" || task.ID != id || task.Mode != protocol.SpeedServer || !task.active() {
		return nil, http.StatusNotFound
	}
	return task.ServerReport, http.StatusOK
}

func (s *server) speedLive(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") == "" || !s.allowedOrigin(r) {
		writeError(w, http.StatusForbidden, "request origin rejected")
		return
	}
	session, err := r.Cookie(adminCookie)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "sign in required")
		return
	}
	id := r.URL.Query().Get("id")
	if _, status := s.speedLiveReport(session.Value, id); status != http.StatusOK {
		writeError(w, status, http.StatusText(status))
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{OriginPatterns: []string{s.cfg.publicURL}})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	ctx := conn.CloseRead(r.Context())
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	lastFrame := time.Now()
	var sent *speedServerView
	for {
		// Recheck the session without holding the admin lock for the connection lifetime.
		report, status := s.speedLiveReport(session.Value, id)
		if status == http.StatusUnauthorized {
			_ = conn.Close(websocket.StatusPolicyViolation, "sign in required")
			return
		}
		if status != http.StatusOK {
			_ = conn.Close(websocket.StatusNormalClosure, "iPerf3 service stopped")
			return
		}
		if report != sent || time.Since(lastFrame) >= 20*time.Second {
			frameCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
			if report != sent {
				err = wsjson.Write(frameCtx, conn, report)
			} else {
				err = conn.Ping(frameCtx)
			}
			cancel()
			if err != nil {
				return
			}
			sent, lastFrame = report, time.Now()
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}
