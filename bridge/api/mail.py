"""Read-only HTTPS to iCloud IMAP. Uses only the Python standard library."""
import base64
import binascii
import hashlib
import hmac
import imaplib
import json
import os
import re
import ssl
from datetime import date
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class MailError(Exception):
    pass


def checked(reply):
    status, data = reply
    if status != 'OK':
        raise MailError('Mail server declined the request')
    return data


def quoted(value):
    return b'"' + value.replace(b'\\', b'\\\\').replace(b'"', b'\\"') + b'"'


def folders(client):
    result = {}
    for row in checked(client.list()):
        if not row or row == b')':
            continue
        meta, literal = row if isinstance(row, tuple) else (row, None)
        match = re.fullmatch(rb'\(([^)]*)\) (?:"(?:\\.|[^"])*"|NIL) (.+)', meta)
        if not match:
            raise MailError('Unreadable mailbox list')
        flags, raw = match.groups()
        if b'\\noselect' in flags.lower().split():
            continue
        if literal is not None:
            raw = literal
        elif raw.startswith(b'"') and raw.endswith(b'"'):
            raw = re.sub(rb'\\(.)', rb'\1', raw[1:-1])
        # IMAP4rev1 represents non-ASCII folder names in modified UTF-7.
        def unicode_name(m):
            chunk = m[1].replace(',', '/')
            return base64.b64decode(chunk + '=' * (-len(chunk) % 4)).decode('utf-16-be') if chunk else '&'
        name = re.sub(r'&([A-Za-z0-9+,]*)-', unicode_name, raw.decode('ascii'))
        result[name] = raw
    return result


def open_folder(client, wire_name):
    checked(client.select(quoted(wire_name), readonly=True))
    _, values = client.response('UIDVALIDITY')
    if not values or not values[0] or not values[0].isdigit():
        raise MailError('Missing mailbox version')
    return int(values[0])


def encode(parts):
    return base64.urlsafe_b64encode(json.dumps(parts, separators=(',', ':')).encode()).decode().rstrip('=')


def decode(value, count):
    try:
        if not isinstance(value, str) or len(value) > 4096:
            raise ValueError
        parts = json.loads(base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True))
        if not isinstance(parts, list) or len(parts) != count:
            raise ValueError
        return parts
    except (ValueError, binascii.Error, UnicodeError):
        raise RequestError(400, 'Invalid message ID or cursor') from None


def text_field(data, key, limit=512):
    if key not in data:
        return None
    value = data[key]
    if not isinstance(value, str) or not 0 < len(value) <= limit or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise RequestError(400, 'Invalid ' + key)
    return value


def number(value, maximum=0xffffffff):
    return type(value) is int and 1 <= value <= maximum


def search_criteria(data):
    terms, common, literals = {}, [], []
    for key in ('from', 'subject', 'text', 'since', 'before'):
        value = text_field(data, key)
        if value is None:
            continue
        terms[key] = value
        if key in ('since', 'before'):
            try:
                parsed = date.fromisoformat(value)
                if parsed.isoformat() != value:
                    raise ValueError
            except ValueError:
                raise RequestError(400, 'Use YYYY-MM-DD for ' + key) from None
            common.extend([key.upper(), parsed.strftime('%d-%b-%Y')])
        elif value.isascii():
            common.extend([key.upper(), quoted(value.encode())])
        else:
            # imaplib sends one literal per command. Intersect Unicode terms on UIDs.
            literals.append((key.upper(), value.encode('utf-8')))
    if 'unread' in data:
        if not isinstance(data['unread'], bool):
            raise RequestError(400, 'Invalid unread filter')
        terms['unread'] = data['unread']
        common.append('UNSEEN' if data['unread'] else 'SEEN')
    return terms, common, literals


def matching_uids(client, common, literals, before_uid):
    args = list(common)
    if before_uid:
        args.extend(['UID', f'1:{before_uid - 1}'])
    result = None
    for term in literals or [None]:
        suffix = []
        if term:
            key, client.literal = term
            suffix = [key]
        rows = checked(client.uid('SEARCH', 'CHARSET', 'UTF-8', *(args + suffix or ['ALL'])))
        # iCloud omits the SEARCH line when nothing matches.
        found = {int(uid) for uid in (rows[0] or b'').split()}
        result = found if result is None else result & found
        if not result:
            break
    return sorted(result, reverse=True)


def fetched(client, ids, attributes):
    rows = checked(client.uid('FETCH', ','.join(map(str, ids)), attributes))
    # A server may put UID and FLAGS after a literal, in the response trailer.
    records = []
    for row in rows:
        if isinstance(row, tuple):
            records.append([row[0], row[1]])
        elif records and isinstance(row, bytes):
            records[-1][0] += row
    for metadata, raw in records:
        uid = re.search(rb'\bUID (\d+)\b', metadata, re.I)
        flags = re.search(rb'\bFLAGS \(([^)]*)\)', metadata, re.I)
        if not uid or not flags:
            raise MailError('Incomplete message metadata')
        yield int(uid[1]), b'\\seen' not in flags[1].lower().split(), BytesParser(policy=policy.default).parsebytes(raw), metadata


def summary(name, version, uid, unread, msg):
    return {'id': encode([name, version, uid]), 'folder': name, 'unread': unread,
            **{key: str(msg[key]) if msg[key] else None for key in ('from', 'to', 'subject', 'date')}}


def search(client, data):
    limit = data.get('limit', 20)
    if not number(limit, 50):
        raise RequestError(400, 'Limit must be 1 to 50')
    terms, filters, literals = search_criteria(data)
    folder = text_field(data, 'folder')
    available = folders(client)
    names = [folder] if folder else sorted(available, key=lambda n: (n.upper() != 'INBOX', n))
    if folder and folder not in available:
        raise RequestError(404, 'Folder not found')
    scope = hashlib.sha256(json.dumps([folder, terms], sort_keys=True).encode()).hexdigest()[:24]
    expected_version, before_uid = None, None
    if 'cursor' in data:
        previous, start, expected_version, before_uid = decode(data['cursor'], 4)
        if previous != scope or not isinstance(start, str) or start not in names:
            raise RequestError(409, 'Folder or search changed; start the search again')
        if (expected_version, before_uid) != (None, None) and not (number(expected_version) and number(before_uid) and before_uid > 1):
            raise RequestError(400, 'Invalid search cursor')
        names = names[names.index(start):]
    messages, next_cursor = [], None
    for i, name in enumerate(names):
        if i >= 4 or len(messages) == limit:
            next_cursor = encode([scope, name, None, None])
            break
        version = open_folder(client, available[name])
        if expected_version and expected_version != version:
            raise RequestError(409, 'Folder changed; start the search again')
        uids = matching_uids(client, filters, literals, before_uid)
        expected_version, before_uid = None, None
        page = uids[:limit - len(messages)]
        if page:
            items = {uid: summary(name, version, uid, unread, msg) for uid, unread, msg, _ in fetched(
                client, page, '(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])')}
            messages.extend(items[uid] for uid in page if uid in items)
        if len(page) < len(uids):
            next_cursor = encode([scope, name, version, page[-1]])
            break
    return {'messages': messages, 'nextCursor': next_cursor}


BODY_BYTES = 512 * 1024
BODY_CHARS = 40000


def read(client, data):
    name, version, uid = decode(data.get('id'), 3)
    if not isinstance(name, str) or not number(version) or not number(uid):
        raise RequestError(400, 'Invalid message ID')
    available = folders(client)
    if name not in available or open_folder(client, available[name]) != version:
        raise RequestError(410, 'Folder changed; search again')
    for actual, unread, msg, meta in fetched(client, [uid], f'(UID FLAGS RFC822.SIZE BODY.PEEK[]<0.{BODY_BYTES}>)'):
        if actual != uid:
            continue
        size = re.search(rb'\bRFC822.SIZE (\d+)\b', meta, re.I)
        if not size:
            raise MailError('Missing message size')
        part = msg.get_body(preferencelist=('plain', 'html'))
        body = None
        if part is not None:
            payload = part.get_payload(decode=True) or b''
            try:
                body = payload.decode(part.get_content_charset() or 'ascii', errors='replace')
            except LookupError:
                body = payload.decode('utf-8', errors='replace')
        return {**summary(name, version, uid, unread, msg), 'body': body[:BODY_CHARS] if body is not None else None,
                'contentType': part.get_content_type() if part is not None else None,
                'truncated': int(size[1]) > BODY_BYTES or (body is not None and len(body) > BODY_CHARS)}
    raise RequestError(404, 'Message no longer in folder')


def mailbox_request(action, data):
    with imaplib.IMAP4_SSL('imap.mail.me.com', 993, ssl_context=ssl.create_default_context(), timeout=8) as client:
        client.login(os.environ['MAIL_USERNAME'], os.environ['MAIL_PASSWORD'])
        return {'search': search, 'read': read}[action](client, data)


class handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        try:
            token = os.environ.get('MAIL_SERVICE_TOKEN')
            if not token or not hmac.compare_digest(self.headers.get('Authorization', '').encode(), ('Bearer ' + token).encode()):
                raise RequestError(401, 'Unauthorized')
            length = self.headers.get('Content-Length', '')
            if not length.isdecimal() or not 0 < int(length) <= 16384:
                raise RequestError(400, 'Invalid request size')
            try:
                payload = json.loads(self.rfile.read(int(length)))
            except (ValueError, UnicodeError):
                raise RequestError(400, 'Invalid JSON') from None
            if not isinstance(payload, dict) or payload.get('action') not in ('search', 'read') or not isinstance(payload.get('input'), dict):
                raise RequestError(400, 'Expected a mail search or read')
            result = mailbox_request(payload['action'], payload['input'])
            status = 200
        except RequestError as error:
            status, result = error.status, {'error': str(error)}
        except (MailError, imaplib.IMAP4.error, OSError, KeyError, ValueError, UnicodeError):
            status, result = 502, {'error': 'iCloud Mail unavailable. Check the mail connection and try again.'}
        body = json.dumps(result).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'private, no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
