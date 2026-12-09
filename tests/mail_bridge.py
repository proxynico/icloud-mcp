"""Exercise the HTTP and IMAP wire protocols without using a real mailbox."""
import http.client
import imaplib
import json
import os
import re
import socketserver
import sys
import threading
import unittest
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridge' / 'api'))
import mail


class Mailbox(socketserver.StreamRequestHandler):
    def handle(self):
        self.wfile.write(b'* OK mail fixture ready\r\n')
        folder = b''
        while line := self.rfile.readline().rstrip(b'\r\n'):
            tag, cmd, *args = line.split(b' ', 2)
            arg = args[0] if args else b''
            self.server.calls.append((cmd, arg))
            if cmd == b'CAPABILITY':
                self.wfile.write(b'* CAPABILITY IMAP4rev1\r\n')
            elif cmd == b'LIST':
                self.wfile.write(b'* LIST (\\Noselect) "/" Parent\r\n* LIST () "/" "Projects &- Bills"\r\n* LIST () "/" {5}\r\nINBOX\r\n')
            elif cmd == b'EXAMINE':
                folder = arg
                self.wfile.write(f'* 2 EXISTS\r\n* OK [UIDVALIDITY {self.server.version}] valid\r\n'.encode())
            elif cmd == b'UID' and arg.startswith(b'SEARCH '):
                literal = re.search(rb'\{(\d+)\}$', arg)
                if literal:
                    self.wfile.write(b'+ go ahead\r\n')
                    self.server.literals.append(self.rfile.read(int(literal[1])))
                    self.rfile.readline()
                ids = [3, 5] if folder == b'"INBOX"' else [8]
                if end := re.search(rb'UID 1:(\d+)', arg):
                    ids = [i for i in ids if i <= int(end[1])]
                if b'TEXT "nothing"' in arg:
                    ids = []
                if ids:
                    self.wfile.write(b'* SEARCH ' + b' '.join(str(i).encode() for i in ids) + b'\r\n')
            elif cmd == b'UID' and arg.startswith(b'FETCH '):
                uids, fields = arg.split(b' ', 2)[1:]
                for uid in uids.split(b','):
                    if uid == b'99':
                        continue
                    data = b'From: Reader <reader@example.test>\r\nSubject: =?utf-8?q?R=C3=A9sum=C3=A9?=\r\n'
                    flags = b'\\Seen' if uid == b'3' else b''
                    if b'RFC822.SIZE' in fields:
                        data += b'Content-Type: text/plain; charset=utf-8\r\n\r\nMessage body'
                        size = b' RFC822.SIZE ' + str(len(data)).encode()
                    else:
                        data += b'\r\n'
                        size = b''
                    self.wfile.write(b'* 1 FETCH (FLAGS (' + flags + b')' + size + b' BODY[] {' + str(len(data)).encode() + b'}\r\n' + data + b' UID ' + uid + b')\r\n')
            elif cmd == b'LOGOUT':
                self.wfile.write(b'* BYE goodbye\r\n' + tag + b' OK logged out\r\n')
                return
            elif cmd != b'LOGIN':
                self.wfile.write(tag + b' BAD unexpected command\r\n')
                continue
            self.wfile.write(tag + b' OK done\r\n')


class MailJourney(unittest.TestCase):
    def test_search_page_read_and_repeat(self):
        with ExitStack() as stack:
            def serve(cls, handler):
                server = stack.enter_context(cls(('127.0.0.1', 0), handler))
                thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01})
                thread.start()
                stack.callback(thread.join)
                stack.callback(server.shutdown)
                return server
            imap = serve(socketserver.ThreadingTCPServer, Mailbox)
            imap.calls, imap.literals, imap.version = [], [], 23
            web = serve(ThreadingHTTPServer, mail.handler)
            stack.enter_context(patch.dict(os.environ, MAIL_SERVICE_TOKEN='fixture', MAIL_USERNAME='user', MAIL_PASSWORD='example'))
            stack.enter_context(patch.object(imaplib, 'IMAP4_SSL', lambda *a, **kw: imaplib.IMAP4(*imap.server_address)))

            def request(action, data, status=200, token='fixture'):
                conn = http.client.HTTPConnection(*web.server_address, timeout=3)
                try:
                    conn.request('POST', '/api/mail', json.dumps({'action': action, 'input': data}), {'Authorization': 'Bearer ' + token})
                    result = conn.getresponse()
                    body = json.load(result)
                    self.assertEqual(result.status, status, body)
                    self.assertIn('no-store', result.getheader('Cache-Control'))
                    return body
                finally:
                    conn.close()

            request('search', {}, 401, token='wrong')
            self.assertFalse(imap.calls)
            filters = {'subject': 'Résumé', 'from': 'Reader "R"', 'since': '2026-01-02', 'before': '2027-01-01', 'limit': 1}
            first = request('search', filters)
            [hit] = first['messages']
            self.assertTrue(hit['unread'])
            self.assertEqual(hit['subject'], 'Résumé')
            message = request('read', {'id': hit['id']})
            self.assertEqual((message['body'], message['contentType'], message['truncated']), ('Message body', 'text/plain', False))
            self.assertEqual(request('search', filters), first)
            second = request('search', {**filters, 'cursor': first['nextCursor']})
            self.assertFalse(second['messages'][0]['unread'])
            third = request('search', {**filters, 'cursor': second['nextCursor']})
            self.assertEqual(third['messages'][0]['folder'], 'Projects & Bills')
            self.assertIsNone(third['nextCursor'])
            self.assertEqual(request('search', {'folder': 'Projects & Bills'})['messages'], third['messages'])
            self.assertEqual(request('search', {'text': 'nothing'}), {'messages': [], 'nextCursor': None})
            self.assertIn('Résumé'.encode(), imap.literals)
            searches = [arg for cmd, arg in imap.calls if cmd == b'UID' and arg.startswith(b'SEARCH ')]
            self.assertIn(b'FROM "Reader \\"R\\""', searches[0])
            self.assertIn(b'SINCE 02-Jan-2026 BEFORE 01-Jan-2027', searches[0])
            for bad in ({'folder': 'Missing'}, {'since': '2026-02-31'}, {'unread': 'yes'}, {'limit': 53}):
                request('search', bad, 404 if 'folder' in bad else 400)
            request('search', {'cursor': first['nextCursor'], 'text': 'other'}, 409)
            request('read', {'id': mail.encode(['INBOX', 23, 99])}, 404)
            imap.version = 24
            request('read', {'id': hit['id']}, 410)
            request('search', {**filters, 'cursor': first['nextCursor']}, 409)
            request('read', {'id': 'invalid'}, 400)
            commands = {cmd for cmd, _ in imap.calls}
            self.assertEqual(commands, {b'CAPABILITY', b'LOGIN', b'LIST', b'EXAMINE', b'UID', b'LOGOUT'})
            self.assertTrue(all(arg.startswith(b'SEARCH ') or (arg.startswith(b'FETCH ') and b'BODY.PEEK[' in arg) for cmd, arg in imap.calls if cmd == b'UID'))


if __name__ == '__main__':
    unittest.main()
