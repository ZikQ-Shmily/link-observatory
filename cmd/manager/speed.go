package main

import (
	"cmp"
	"maps"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"link-observatory/internal/protocol"
)

const speedAgentFreshness = 40 * time.Second

type speedSettings struct {
	BrowserOrigin string `json:"browser_origin,omitempty"`
	Port          int    `json:"port,omitempty"`
}

func (settings speedSettings) port() int {
	if protocol.ValidSpeedPort(settings.Port) {
		return settings.Port
	}
	return protocol.SpeedIPerfPort
}

type speedAgent struct {
	seen           time.Time
	iperf          bool
	browserMaxMiB  int
	browserStreams int
	iperfStreams   int
}

type speedTask struct {
	protocol.SpeedJob
	TargetID           string                  `json:"target_id"`
	Target             string                  `json:"target_name"`
	ProbeID            string                  `json:"probe_id,omitempty"`
	Probe              string                  `json:"probe_name,omitempty"`
	ExpiresAt          time.Time               `json:"expires_at"`
	Status             string                  `json:"status"`
	Results            []protocol.SpeedResult  `json:"results,omitempty"`
	Progress           *protocol.SpeedProgress `json:"progress,omitempty"`
	ServerReport       *speedServerView        `json:"server_report,omitempty"`
	BrowserUploadBytes int64                   `json:"browser_upload_bytes,omitempty"`
	Error              string                  `json:"error,omitempty"`
	runnerID           string
}

func (task speedTask) active() bool {
	return task.Status == protocol.SpeedWaiting || task.Status == protocol.SpeedReady || task.Status == protocol.SpeedRunning
}

type speedTargetView struct {
	protocol.Target
	BrowserOrigin  string `json:"browser_origin,omitempty"`
	IPerfPort      int    `json:"iperf_port"`
	Runner         string `json:"runner"`
	IPerf          bool   `json:"iperf"`
	BrowserStreams int    `json:"browser_max_streams"`
}

type speedProbeView struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Location     string `json:"location"`
	ISP          string `json:"isp"`
	Live         bool   `json:"live"`
	IPerf        bool   `json:"iperf"`
	IPerfStreams int    `json:"iperf_max_streams"`
}

type speedView struct {
	Targets []speedTargetView `json:"targets"`
	Probes  []speedProbeView  `json:"probes"`
	Task    *speedTask        `json:"task,omitempty"`
}

func (s *server) speedAvailability(id string, now time.Time) (live, iperf bool) {
	agent := s.speedAgents[id]
	live = now.Sub(agent.seen) <= speedAgentFreshness
	return live, live && agent.iperf
}

func (s *server) getSpeed(w http.ResponseWriter, _ *http.Request) {
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reconcileSpeed(now)
	view := speedView{Targets: []speedTargetView{}, Probes: []speedProbeView{}, Task: s.publicSpeedTask()}
	for _, target := range s.state.Targets {
		live, iperf := s.speedAvailability(target.ReturnRunner, now)
		runner := "missing"
		if target.ReturnRunner != "" {
			runner = "waiting"
			if live {
				runner = "online"
			}
		}
		view.Targets = append(view.Targets, speedTargetView{
			Target: target.Target, Runner: runner, IPerf: iperf,
			BrowserOrigin: target.Speed.BrowserOrigin, IPerfPort: target.Speed.port(),
			BrowserStreams: s.browserStreamLimit(target.ReturnRunner),
		})
	}
	for _, node := range s.state.Nodes {
		live, iperf := s.speedAvailability(node.ID, now)
		view.Probes = append(view.Probes, speedProbeView{ID: node.ID, Name: node.Name, Location: node.Location, ISP: node.ISP, Live: live, IPerf: iperf, IPerfStreams: s.iperfStreamLimit(node.ID)})
	}
	rank := orderPositions(s.state.TargetOrder)
	slices.SortFunc(view.Targets, func(a, b speedTargetView) int {
		return cmp.Or(cmp.Compare(rank[a.ID], rank[b.ID]), cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
	})
	rank = orderPositions(s.state.NodeOrder)
	slices.SortFunc(view.Probes, func(a, b speedProbeView) int {
		return cmp.Or(cmp.Compare(rank[a.ID], rank[b.ID]), cmp.Compare(a.Name, b.Name), cmp.Compare(a.ID, b.ID))
	})
	writeJSON(w, http.StatusOK, view)
}

func (s *server) browserStreamLimit(id string) int {
	if s.speedAgents[id].browserStreams >= protocol.MaxBrowserStreams {
		return protocol.MaxBrowserStreams
	}
	return protocol.BrowserLegacyStreams
}

func (s *server) iperfStreamLimit(id string) int {
	return min(protocol.MaxIPerfStreams, max(1, s.speedAgents[id].iperfStreams))
}

func (s *server) setSpeed(w http.ResponseWriter, r *http.Request) {
	var config speedSettings
	if !decodeJSON(w, r, &config, 4096) {
		return
	}
	if !protocol.ValidSpeedPort(config.Port) {
		writeError(w, http.StatusBadRequest, "iPerf3 端口须在 1024–65535 之间。")
		return
	}
	config.BrowserOrigin = strings.TrimSpace(config.BrowserOrigin)
	if config.BrowserOrigin != "" {
		origin, valid := protocol.SpeedOrigin(config.BrowserOrigin)
		if !valid {
			writeError(w, http.StatusBadRequest, "浏览器测速地址须为 HTTPS 源地址，不含路径或查询参数。")
			return
		}
		config.BrowserOrigin = origin
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id := r.PathValue("id")
	target, ok := s.state.Targets[id]
	if !ok {
		writeError(w, http.StatusNotFound, "监测目标不存在。")
		return
	}
	s.reconcileSpeed(time.Now().UTC())
	if s.speedTask.active() && s.speedTask.TargetID == id {
		writeError(w, http.StatusConflict, "请先结束该目标的测速。")
		return
	}
	target.Speed = config
	next := s.state
	next.Targets = maps.Clone(next.Targets)
	next.Targets[id] = target
	if s.commit(w, next) {
		writeJSON(w, http.StatusOK, config)
	}
}

func (s *server) startSpeed(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Mode           string                `json:"mode"`
		TargetID       string                `json:"target_id"`
		ProbeID        string                `json:"probe_id"`
		Options        protocol.SpeedOptions `json:"options"`
		BrowserSeconds int                   `json:"browser_seconds"`
		BrowserStreams int                   `json:"browser_streams"`
	}
	if !decodeJSON(w, r, &input, 4096) {
		return
	}
	var browserQuota int
	switch input.Mode {
	case protocol.SpeedBrowser:
		input.Options = protocol.SpeedOptions{}
		if !protocol.ValidBrowserStreams(input.BrowserStreams) {
			writeError(w, http.StatusBadRequest, "浏览器测速并行数须为 1、2 或 4。")
			return
		}
		if input.BrowserSeconds == 0 {
			input.BrowserSeconds = 10
		}
		browserQuota = protocol.BrowserQuotaForSeconds(input.BrowserSeconds)
		if browserQuota == 0 {
			writeError(w, http.StatusBadRequest, "浏览器测速时长须为 5、10 或 20 秒。")
			return
		}
	case protocol.SpeedServer:
		input.Options = protocol.SpeedOptions{}
	case protocol.SpeedProbe:
		if !input.Options.Valid() {
			writeError(w, http.StatusBadRequest, "测速协议、方向、时长或 UDP 码率无效。")
			return
		}
	default:
		writeError(w, http.StatusBadRequest, "测速方式无效。")
		return
	}

	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reconcileSpeed(now)
	if s.speedTask.active() {
		writeError(w, http.StatusConflict, "已有测速任务正在运行。")
		return
	}
	target, ok := s.state.Targets[input.TargetID]
	if !ok {
		writeError(w, http.StatusNotFound, "监测目标不存在。")
		return
	}
	live, iperf := s.speedAvailability(target.ReturnRunner, now)
	if target.ReturnRunner == "" || !live {
		writeError(w, http.StatusConflict, "测速服务器需要已部署并在线的新版回程端。")
		return
	}
	job := protocol.SpeedJob{ID: randomHex(16), Mode: input.Mode, Address: target.IP, Port: target.Speed.port(), Options: input.Options}
	task := speedTask{
		SpeedJob: job, TargetID: target.ID, Target: target.Name,
		Status: protocol.SpeedWaiting, ExpiresAt: now.Add(2 * time.Minute), runnerID: target.ReturnRunner,
	}
	if input.Mode == protocol.SpeedBrowser {
		origin, valid := protocol.SpeedOrigin(s.cfg.publicURL)
		_, hasEndpoint := protocol.SpeedOrigin(target.Speed.BrowserOrigin)
		if !valid || !hasEndpoint {
			writeError(w, http.StatusConflict, "请先配置回程端的浏览器测速 HTTPS 地址。")
			return
		}
		task.Origin, task.BrowserToken = origin, randomHex(32)
		task.BrowserQuotaMiB = min(browserQuota, protocol.SupportedBrowserQuota(s.speedAgents[target.ReturnRunner].browserMaxMiB))
		task.BrowserStreams = min(max(1, input.BrowserStreams), s.browserStreamLimit(target.ReturnRunner))
	} else if !iperf {
		writeError(w, http.StatusConflict, "请在当前目标的回程端主机安装 iPerf3。")
		return
	}
	if input.Mode == protocol.SpeedProbe {
		probe, exists := s.state.Nodes[input.ProbeID]
		_, probeIPerf := s.speedAvailability(probe.ID, now)
		if !exists || !probeIPerf {
			writeError(w, http.StatusConflict, "请选择已在线且安装 iPerf3 的新版探针。")
			return
		}
		if input.Options.StreamCount() > s.iperfStreamLimit(probe.ID) {
			writeError(w, http.StatusConflict, "请升级发起探针后再使用所选并行数。")
			return
		}
		task.ProbeID, task.Probe = probe.ID, probe.Name
	} else if input.Mode == protocol.SpeedServer {
		task.ExpiresAt = now.Add(5 * time.Minute)
	}
	s.speedTask = task
	writeJSON(w, http.StatusAccepted, struct {
		*speedTask
		BrowserToken string `json:"browser_token,omitempty"`
	}{s.publicSpeedTask(), task.BrowserToken})
}

func (s *server) stopSpeed(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reconcileSpeed(time.Now().UTC())
	if s.speedTask.ID == r.PathValue("id") && s.speedTask.active() {
		s.speedTask.Status = protocol.SpeedStopped
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) reconcileSpeed(now time.Time) {
	task := &s.speedTask
	if !task.active() {
		return
	}
	target := s.state.Targets[task.TargetID]
	if target.ReturnRunner != task.runnerID || target.IP != task.Address ||
		(task.ProbeID != "" && s.state.Nodes[task.ProbeID].Credential == "") {
		task.Status, task.Error = protocol.SpeedStopped, "测速服务器或探针的配置已更改。"
	} else if !now.Before(task.ExpiresAt) {
		task.Status = protocol.SpeedExpired
	}
}

func (s *server) publicSpeedTask() *speedTask {
	if s.speedTask.ID == "" {
		return nil
	}
	view := s.speedTask
	view.BrowserToken, view.Origin = "", ""
	return &view
}

func (s *server) pollSpeed(w http.ResponseWriter, r *http.Request) {
	var input protocol.SpeedPoll
	if !decodeJSON(w, r, &input, 8192) {
		return
	}
	now := time.Now().UTC()
	s.mu.Lock()
	defer s.mu.Unlock()
	node, ok := s.agent(w, r)
	if !ok {
		return
	}
	if s.speedAgents == nil {
		s.speedAgents = make(map[string]speedAgent)
	}
	for id, agent := range s.speedAgents {
		if now.Sub(agent.seen) > speedAgentFreshness {
			delete(s.speedAgents, id)
		}
	}
	browserMaxMiB := protocol.SupportedBrowserQuota(input.BrowserMaxMiB)
	s.speedAgents[node.ID] = speedAgent{
		seen: now, iperf: input.IPerf, browserMaxMiB: browserMaxMiB,
		browserStreams: input.BrowserMaxStreams, iperfStreams: input.IPerfMaxStreams,
	}
	s.reconcileSpeed(now)
	task := &s.speedTask
	role := ""
	switch node.ID {
	case task.runnerID:
		role = "listener"
	case task.ProbeID:
		role = "client"
	}
	if !task.active() || role == "" {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	if role == "listener" && task.Mode == protocol.SpeedBrowser && task.Status == protocol.SpeedWaiting {
		task.BrowserQuotaMiB = min(task.BrowserQuotaMiB, browserMaxMiB)
		task.BrowserStreams = min(task.BrowserStreams, s.browserStreamLimit(node.ID))
	}
	if input.ID == task.ID {
		task.acceptPoll(role, input)
	}
	if !task.active() || (role == "client" && task.Status == protocol.SpeedWaiting) {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	job := task.SpeedJob
	job.Role = role
	job.SecondsLeft = int(math.Ceil(task.ExpiresAt.Sub(now).Seconds()))
	writeJSON(w, http.StatusOK, job)
}

func (task *speedTask) acceptPoll(role string, input protocol.SpeedPoll) {
	switch {
	case input.Status == protocol.SpeedFailed:
		if role == "client" {
			if task.Status == protocol.SpeedWaiting {
				return
			}
			if validSpeedResults(task.Options.Direction, input.Results, false) {
				task.Results = input.Results
			}
		}
		task.Status, task.Progress = protocol.SpeedFailed, nil
		task.Error = input.Error
		if len(task.Error) > 750 {
			task.Error = task.Error[:750]
		}
	case role == "listener" && input.Status == protocol.SpeedReady:
		if task.Status == protocol.SpeedWaiting {
			task.Status = protocol.SpeedReady
		}
		switch task.Mode {
		case protocol.SpeedServer:
			task.updateSpeedServerReport(input.ServerReport)
		case protocol.SpeedBrowser:
			if input.BrowserUploadBytes <= int64(task.BrowserQuotaMiB)<<20 {
				task.BrowserUploadBytes = max(task.BrowserUploadBytes, input.BrowserUploadBytes)
			}
		}
	case role == "client" && input.Status == protocol.SpeedRunning && task.Status != protocol.SpeedWaiting:
		task.Status = protocol.SpeedRunning
		progress := input.Progress
		if progress != nil && (progress.Direction == "forward" || progress.Direction == "reverse") &&
			(task.Options.Direction == "both" || progress.Direction == task.Options.Direction) &&
			progress.BitsPerSecond >= 0 && progress.ElapsedSeconds > 0 && progress.ElapsedSeconds <= float64(task.Options.Seconds+5) {
			task.Progress = progress
		}
	case role == "client" && input.Status == protocol.SpeedDone && task.Status != protocol.SpeedWaiting &&
		validSpeedResults(task.Options.Direction, input.Results, true):
		task.Status, task.Results, task.Progress = protocol.SpeedDone, input.Results, nil
	}
}

func validSpeedResults(direction string, results []protocol.SpeedResult, complete bool) bool {
	remaining := []string{direction}
	if direction == "both" {
		remaining = []string{"forward", "reverse"}
	}
	if complete && len(results) != len(remaining) {
		return false
	}
	for _, result := range results {
		index := slices.Index(remaining, result.Direction)
		if index < 0 || result.BitsPerSecond < 0 || result.JitterMS < 0 ||
			result.LostPercent < 0 || result.LostPercent > 100 {
			return false
		}
		remaining = remaining[index+1:]
	}
	return true
}

func (s *server) speedCSP() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	sources := []string{"'self'"}
	if origin, valid := protocol.SpeedOrigin(s.cfg.publicURL); valid {
		if strings.HasPrefix(origin, "https://") {
			sources = append(sources, "wss://"+strings.TrimPrefix(origin, "https://")+speedLivePath)
		} else {
			sources = append(sources, "ws://"+strings.TrimPrefix(origin, "http://")+speedLivePath)
		}
	}
	seen := make(map[string]bool)
	for _, target := range s.state.Targets {
		origin, valid := protocol.SpeedOrigin(target.Speed.BrowserOrigin)
		if valid && !seen[origin] {
			seen[origin] = true
			sources = append(sources, origin+protocol.SpeedHTTPPath)
		}
	}
	slices.Sort(sources[1:])
	return strings.Join(sources, " ")
}
