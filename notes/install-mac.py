"""Install the Notes helper in the signed-in macOS user's session."""
import hashlib
import os
from pathlib import Path
import plistlib
import shutil
import subprocess

label = 'io.sudx.icloud-notes'
home = Path.home()
program = home / 'Library/Application Support' / label
plist = home / 'Library/LaunchAgents' / (label + '.plist')
domain = 'gui/' + str(os.getuid())
account = subprocess.check_output(['/usr/bin/osascript', '-l', 'JavaScript', '-e', '''
const ids = Application('com.apple.Notes').accounts.whose({name:'iCloud'}).id();
if (ids.length !== 1) throw new Error('Expected one synced iCloud Notes account');
ids[0];'''], text=True).strip()
if not account:
    raise SystemExit('Missing iCloud Notes account')
op = home / 'bin/op'
bun = Path('/opt/homebrew/bin/bun')
if not op.is_file() or not bun.is_file():
    raise SystemExit('This installer requires ~/bin/op and /opt/homebrew/bin/bun')
token = subprocess.check_output([op, 'read', '--no-newline', 'op://Agent Automation/iCloud Notes service - Executor/credential'])
if len(token) < 32:
    raise SystemExit('Expected a dedicated random Notes token of at least 32 characters')
digest = hashlib.sha256(b'Bearer ' + token).hexdigest()
program.mkdir(mode=0o700, parents=True, exist_ok=True)
for name in ['server.ts', 'reader.js']:
    shutil.copyfile(Path(__file__).with_name(name), program / name)
plist.parent.mkdir(parents=True, exist_ok=True)
config = {
    'Label': label, 'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 30,
    'ProgramArguments': [str(bun), str(program / 'server.ts'), account],
    'EnvironmentVariables': {'NOTES_AUTH_DIGEST': digest},
}
plist.write_bytes(plistlib.dumps(config))
if subprocess.run(['launchctl', 'print', domain + '/' + label], capture_output=True).returncode == 0:
    subprocess.run(['launchctl', 'bootout', domain + '/' + label], check=True)
subprocess.run(['launchctl', 'bootstrap', domain, str(plist)], check=True)
