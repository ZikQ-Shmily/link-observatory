package protocol

import (
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

const (
	SpeedPollPath  = "/api/agent/speed"
	SpeedHTTPPath  = "/link-speed/"
	SpeedHTTPPort  = 8765
	SpeedIPerfPort = 5201
	MaxUDPMbps     = 1000

	SpeedBrowser = "browser"
	SpeedProbe   = "probe"
	SpeedServer  = "server"

	SpeedWaiting = "waiting"
	SpeedReady   = "ready"
	SpeedRunning = "running"
	SpeedDone    = "done"
	SpeedFailed  = "failed"
	SpeedStopped = "stopped"
	SpeedExpired = "expired"
)

type SpeedOptions struct {
	Protocol  string `json:"protocol"`
	Direction string `json:"direction"`
	Seconds   int    `json:"seconds"`
	UDPMbps   int    `json:"udp_mbps,omitempty"`
}

func ValidSpeedPort(port int) bool {
	return port >= 1024 && port <= 65535
}

func (options SpeedOptions) Valid() bool {
	return (options.Seconds == 5 || options.Seconds == 10 || options.Seconds == 20) &&
		(options.Direction == "forward" || options.Direction == "reverse" || options.Direction == "both") &&
		((options.Protocol == "tcp" && options.UDPMbps == 0) ||
			(options.Protocol == "udp" && options.UDPMbps >= 1 && options.UDPMbps <= MaxUDPMbps))
}

type SpeedJob struct {
	ID           string       `json:"id"`
	Mode         string       `json:"mode"`
	Role         string       `json:"role"`
	SecondsLeft  int          `json:"seconds_left"`
	Address      string       `json:"address,omitempty"`
	Port         int          `json:"port,omitempty"`
	Options      SpeedOptions `json:"options,omitzero"`
	BrowserToken string       `json:"browser_token,omitempty"`
	Origin       string       `json:"origin,omitempty"`
}

type SpeedResult struct {
	Direction     string  `json:"direction"`
	BitsPerSecond float64 `json:"bits_per_second"`
	JitterMS      float64 `json:"jitter_ms,omitempty"`
	LostPercent   float64 `json:"lost_percent,omitempty"`
}

type SpeedPoll struct {
	IPerf   bool          `json:"iperf"`
	ID      string        `json:"id,omitempty"`
	Status  string        `json:"status,omitempty"`
	Results []SpeedResult `json:"results,omitempty"`
	Error   string        `json:"error,omitempty"`
}

// SpeedOrigin returns a canonical origin suitable for HTTPS, CORS, and CSP.
// HTTP is supported for local development on loopback only.
func SpeedOrigin(raw string) (string, bool) {
	value := strings.TrimSpace(raw)
	u, err := url.Parse(value)
	if err != nil || u.User != nil || u.RawQuery != "" || u.ForceQuery ||
		strings.Contains(value, "#") || (u.Path != "" && u.Path != "/") ||
		u.RawPath != "" || strings.HasSuffix(u.Host, ":") {
		return "", false
	}
	host, ok := NormalizeTargetAddress(u.Hostname())
	if strings.EqualFold(u.Hostname(), "localhost") {
		host, ok = "localhost", true
	}
	ip, _ := netip.ParseAddr(host)
	if !ok || (u.Scheme != "https" && !(u.Scheme == "http" && (host == "localhost" || ip.IsLoopback()))) {
		return "", false
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return "", false
		}
		if u.Scheme == "https" && n == 443 || u.Scheme == "http" && n == 80 {
			port = ""
		} else {
			port = strconv.Itoa(n)
		}
	}
	if port != "" {
		host = net.JoinHostPort(host, port)
	} else if ip.Is6() {
		host = "[" + host + "]"
	}
	return u.Scheme + "://" + host, true
}
