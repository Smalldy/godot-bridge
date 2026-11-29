# HTTP action API

The task center also exposes its action vocabulary over HTTP for external integrations and diagnostics.

```sh
# create a task from outside the GUI (any HTTP client)
curl -s -X POST http://127.0.0.1:<port>/godot-bridge/task-center/action \
  -H 'content-type: application/json' \
  -d '{"action":"create","project":"/path/to/game","title":"A","writeFiles":["scripts/a.gd"],"verify":{"command":"npm run verify"}}'
# start / pause dispatch
curl -s -X POST http://127.0.0.1:<port>/godot-bridge/task-center/action \
  -H 'content-type: application/json' -d '{"action":"start","project":"/path/to/game"}'
curl -s -X POST http://127.0.0.1:<port>/godot-bridge/task-center/action \
  -H 'content-type: application/json' -d '{"action":"pause","project":"/path/to/game"}'
```

`npm test` covers board, service, locks, dispatch, git, harness, routes, tool, activation, target history and the browser half.
