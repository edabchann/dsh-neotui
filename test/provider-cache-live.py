#!/usr/bin/env python3
"""Provider form → disposable Host → loopback Chat stream → /cache.

Run with --cli /path/to/dsh/lib/bin.js, never a user's Host URL or token.
"""
import argparse
import http.server
import json
import os
from pathlib import Path
import runpy
import subprocess
import threading
import time

ROOT = Path(__file__).resolve().parents[1]


class MockChat(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers['content-length'])))
        # Keep only the fact that a nonempty key was sent, not its value.
        if self.path == '/v1/chat/completions' and payload.get('model') == 'test-chat':
            self.server.keys.append(bool(payload.get('prompt_cache_key')))
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.end_headers()
        for part in [{'index': 0, 'delta': {'role': 'assistant', 'content': 'test-ok'}, 'finish_reason': None},
                     {'index': 0, 'delta': {}, 'finish_reason': 'stop'}, None]:
            chunk = {'id': 'chatcmpl-stub', 'model': 'test-chat', 'object': 'chat.completion.chunk',
                     'created': int(time.time()), 'choices': [part] if part else []}
            if not part:
                chunk['usage'] = {'prompt_tokens': 100, 'completion_tokens': 10, 'total_tokens': 110,
                                  'prompt_tokens_details': {'cached_tokens': 75}}
            self.wfile.write(f'data: {json.dumps(chunk)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


def check_form(fx, port, token, _deltas, protocol, _history_endpoint="session/page"):
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), MockChat) as mock:
        mock.keys = []
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        try:
            env = fx.private_env(os.path.join(fx.TESTHOME, 'client'))
            # Both the random port and temporary operator token originate in
            # the fixture, never the ambient profile or command-line arguments.
            subprocess.run(['node', str(ROOT / 'test/provider-cache-live.mjs')],
                           cwd=fx.REPO, env=env, timeout=65, check=True, text=True,
                           input=json.dumps(dict(port=port, token=token, stub=mock.server_port, protocol=protocol)))
            if not mock.keys or (protocol == '0.3' and not any(mock.keys)):
                raise RuntimeError('missing loopback request or expected prompt_cache_key')
            print('PASS loopback request' + (' with prompt_cache_key' if protocol == '0.3' else ''))
        finally:
            mock.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cli', required=True)
    parser.add_argument('--previous', action='store_true', help='verify 0.2 instead of 0.3')
    args = parser.parse_args()
    compat = runpy.run_path(str(ROOT / 'test/compat-previous.py'))
    generations = ('0.2',) if args.previous else ('0.3', '0.4')
    cli = compat['cli_version'](args.cli, generations)
    compat['check'](*cli, '0.1.5' if args.previous else '0.3', run_scenario=check_form)
