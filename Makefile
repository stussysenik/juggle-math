.PHONY: build wasm-exec serve clean all

all: build wasm-exec

build:
	GOOS=js GOARCH=wasm go build -o web/main.wasm .

wasm-exec:
	@# Try misc/wasm first (Go 1.22+), fall back to lib/wasm (older)
	@if [ -f "$$(go env GOROOT)/misc/wasm/wasm_exec.js" ]; then \
		cp "$$(go env GOROOT)/misc/wasm/wasm_exec.js" web/wasm_exec.js; \
	elif [ -f "$$(go env GOROOT)/lib/wasm/wasm_exec.js" ]; then \
		cp "$$(go env GOROOT)/lib/wasm/wasm_exec.js" web/wasm_exec.js; \
	else \
		echo "ERROR: wasm_exec.js not found in GOROOT"; exit 1; \
	fi

serve: all
	@echo "Serving at http://localhost:8080"
	cd web && python3 -m http.server 8080

clean:
	rm -f web/main.wasm web/wasm_exec.js
