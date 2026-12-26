// Package iosproxy embeds mihomo (Clash Meta core) as an in-process library for the iOS app.
//
// The Rust side writes the mihomo config (JSON, also valid YAML) to
//   $TMPDIR/hg_proxy_<port>.json
// and calls Start(port). On failure the error text is written to
//   $TMPDIR/hg_proxy_<port>.err
// so that Rust can read it without dealing with NSString/NSError.
package iosproxy

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"

	_ "github.com/sagernet/gomobile"

	"github.com/metacubex/mihomo/hub"
	"github.com/metacubex/mihomo/hub/executor"
)

var (
	mu     sync.Mutex
	active = make(map[int32]bool)
)

func configPath(port int32) string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("hg_proxy_%d.json", port))
}

func errorPath(port int32) string {
	return filepath.Join(os.TempDir(), fmt.Sprintf("hg_proxy_%d.err", port))
}

// Start reads the mihomo config for port from the temp file and starts an
// in-process mihomo instance. On failure the reason is written to the err file.
func Start(port int32) (err error) {
	defer func() {
		if err != nil {
			_ = os.WriteFile(errorPath(port), []byte(err.Error()), 0o600)
		}
	}()

	content, err := os.ReadFile(configPath(port))
	if err != nil {
		return err
	}

	mu.Lock()
	defer mu.Unlock()
	if len(active) > 0 {
		executor.Shutdown()
		active = make(map[int32]bool)
	}
	if err = hub.Parse(content); err != nil {
		return err
	}
	active[port] = true
	_ = os.Remove(errorPath(port))
	return nil
}

// Stop stops the running mihomo instance (if any).
func Stop(port int32) {
	mu.Lock()
	defer mu.Unlock()
	if active[port] {
		executor.Shutdown()
		delete(active, port)
	}
}

// Running reports whether an instance is running for port.
func Running(port int32) bool {
	mu.Lock()
	defer mu.Unlock()
	return active[port]
}
