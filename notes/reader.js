// Run by macOS JavaScript for Automation. Only this file talks to Notes.
ObjC.import('Foundation');

function run() {
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const request = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding)));
  const { accountId, action, input } = request;
  const account = Application('com.apple.Notes').accounts.byId(accountId);
  // Resolve the account first: an unavailable account must not look like an empty library.
  if (account.id() !== accountId) throw new Error('iCloud account unavailable');
  const unlocked = { passwordProtected: false };

  function noteInfo(id, includeText) {
    // Scope every lookup to this account, including IDs supplied directly to read.
    const matches = account.notes.whose({ _and: [{ id }, unlocked] });
    if (matches.id().length !== 1) return null;
    const props = matches[0].properties();
    if (props.id !== id || props.passwordProtected !== false) return null;
    const info = { id, title: props.name, folder: props.container.name(), modifiedAt: props.modificationDate.toISOString() };
    if (includeText) {
      const start = input.offset;
      const end = start + 24000;
      info.text = props.plaintext.slice(start, end);
      info.nextOffset = end < props.plaintext.length ? end : null;
    }
    return info;
  }

  if (action === 'read') {
    const note = noteInfo(input.id, true);
    return JSON.stringify(note ? { note } : { notFound: true });
  }
  const criteria = input.query ? { _and: [unlocked, { _or: [
    { name: { _contains: input.query } }, { plaintext: { _contains: input.query } },
  ] }] } : unlocked;
  const ids = account.notes.whose(criteria).id().sort().filter(id => id > input.after);
  const page = ids.slice(0, input.limit);
  return JSON.stringify({ notes: page.map(id => noteInfo(id, false)).filter(Boolean),
    nextAfter: ids.length > page.length ? page[page.length - 1] : null });
}
