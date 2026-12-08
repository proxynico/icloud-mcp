import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const input = readFileSync(0, "utf8");
const { accountId } = JSON.parse(input);
if (accountId === "offline") process.exit(1);
const reader = readFileSync(new URL("../notes/reader.js", import.meta.url), "utf8");
const fixture = [
  { id: "a", name: "Receipt", plaintext: "Ticket 001", passwordProtected: false },
  { id: "b", name: "Itinerary", plaintext: "Save the receipt. " + "x".repeat(24000), passwordProtected: false },
  { id: "c", name: "Receipt", plaintext: "Locked text", passwordProtected: true },
];
type Note = (typeof fixture)[number];
type Filter = { _and?: Filter[]; _or?: Filter[]; id?: string; passwordProtected?: boolean; name?: { _contains: string }; plaintext?: { _contains: string } };
function matches(note: Note, filter: Filter): boolean {
  if (filter._and) return filter._and.every(part => matches(note, part));
  if (filter._or) return filter._or.some(part => matches(note, part));
  if (filter.id !== undefined) return note.id === filter.id;
  if (filter.passwordProtected !== undefined) return note.passwordProtected === filter.passwordProtected;
  if (filter.name) return note.name.toLowerCase().includes(filter.name._contains.toLowerCase());
  if (filter.plaintext) return note.plaintext.toLowerCase().includes(filter.plaintext._contains.toLowerCase());
  throw new Error("Unexpected Notes predicate");
}
const app = { accounts: { byId(id: string) {
  if (id !== "synced iCloud account") throw new Error("Wrong account");
  return { id: () => accountId, notes: { whose(filter: Filter) {
    const result = fixture.filter(note => matches(note, filter));
    const refs = result.map(note => ({ properties: () => {
      if (note.passwordProtected) throw new Error("Tried to read a locked note");
      return { ...note, modificationDate: new Date(0), container: { name: () => "Archive" } };
    } }));
    return Object.assign(refs, { id: () => result.map(note => note.id) });
  } } };
} } };
const result = runInNewContext(reader + "\nrun()", {
  Application: () => app, ObjC: { import() {}, unwrap: () => input },
  $: { NSFileHandle: { fileHandleWithStandardInput: {} }, NSString: { alloc: { initWithDataEncoding() {} } } },
});
process.stdout.write(result);
