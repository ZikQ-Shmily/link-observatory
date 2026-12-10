package protocol

import (
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

const (
	SpeedPollPath     = "/api/agent/speed"
	SpeedHTTPPath     = "/link-speed/"
	SpeedHTTPPort     = 8765
	SpeedIPerfPort    = 5201
	MaxUDPMbps        = 1000
	MaxIPerfStreams   = 8
	MaxBrowserStreams = 4

	BrowserRequestMiB     = 32
	BrowserLegacyStreams  = 2
	BrowserLegacyQuotaMiB = 128
	BrowserMaxQuotaMiB    = 512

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
	Streams   int    `json:"streams,omitempty"`
}

func ValidSpeedPort(port int) bool {
	return port >= 1024 && port <= 65535
}

func BrowserQuotaForSeconds(seconds int) int {
	switch seconds {
	case 5:
		return BrowserLegacyQuotaMiB
	case 10:
		return 256
	case 20:
		return BrowserMaxQuotaMiB
	default:
		return 0
	}
}

// An omitted quota from a previous version represents its original 128 MiB limit.
func SupportedBrowserQuota(quotaMiB int) int {
	return min(BrowserMaxQuotaMiB, max(BrowserLegacyQuotaMiB, quotaMiB))
}

func ValidBrowserStreams(streams int) bool {
	return streams == 0 || streams == 1 || streams == 2 || streams == MaxBrowserStreams
}

func (options SpeedOptions) StreamCount() int {
	return max(1, options.Streams)
}

func (options SpeedOptions) Valid() bool {
	return (ValidBrowserStreams(options.Streams) || options.Streams == MaxIPerfStreams) &&
		(options.Seconds == 5 || options.Seconds == 10 || options.Seconds == 20) &&
		(options.Direction == "forward" || options.Direction == "reverse" || options.Direction == "both") &&
		((options.Protocol == "tcp" && options.UDPMbps == 0) ||
			(options.Protocol == "udp" && options.UDPMbps >= 1 && options.UDPMbps <= MaxUDPMbps))
}

type SpeedJob struct {
	ID              string       `json:"id"`
	Mode            string       `json:"mode"`
	Role            string       `json:"role"`
	SecondsLeft     int          `json:"seconds_left"`
	Address         string       `json:"address,omitempty"`
	Port            int          `json:"port,omitempty"`
	Options         SpeedOptions `json:"options,omitzero"`
	BrowserToken    string       `json:"browser_token,omitempty"`
	BrowserQuotaMiB int          `json:"browser_quota_mib,omitempty"`
	BrowserStreams  int          `json:"browser_streams,omitempty"`
	Origin          string       `json:"origin,omitempty"`
}

type SpeedResult struct {
	Direction     string  `json:"direction"`
	BitsPerSecond float64 `json:"bits_per_second"`
	JitterMS      float64 `json:"jitter_ms,omitempty"`
	LostPercent   float64 `json:"lost_percent,omitempty"`
}

type SpeedProgress struct {
	Direction      string  `json:"direction"`
	BitsPerSecond  float64 `json:"bits_per_second"`
	ElapsedSeconds float64 `json:"elapsed_seconds"`
}

type SpeedServerSample struct {
	Protocol       string  `json:"protocol"`
	Status         string  `json:"status"`
	BitsPerSecond  float64 `json:"bits_per_second"`
	ElapsedSeconds float64 `json:"elapsed_seconds,omitempty"`
}

type SpeedServerReport struct {
	Forward SpeedServerSample `json:"forward,omitzero"`
	Reverse SpeedServerSample `json:"reverse,omitzero"`
}

type SpeedPoll struct {
	IPerf              bool               `json:"iperf"`
	BrowserMaxMiB      int                `json:"browser_max_mib,omitempty"`
	BrowserMaxStreams  int                `json:"browser_max_streams,omitempty"`
	BrowserUploadBytes int64              `json:"browser_upload_bytes,omitempty"`
	IPerfMaxStreams    int                `json:"iperf_max_streams,omitempty"`
	ID                 string             `json:"id,omitempty"`
	Status             string             `json:"status,omitempty"`
	Results            []SpeedResult      `json:"results,omitempty"`
	Error              string             `json:"error,omitempty"`
	Progress           *SpeedProgress     `json:"progress,omitempty"`
	ServerReport       *SpeedServerReport `json:"server_report,omitempty"`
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
