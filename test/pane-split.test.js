'use strict';
// Split view (⿻): two panes on the same server must each own their terminal tabs, xterm nodes, Use sudo and Files
// state (1.4.13). Before, both panes shared S(id).terms and drew the tab strip with a global $('#ttabs'), so the
// right pane's strip landed in the left pane and the xterms moved into the right pane.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path');
const rd = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const app = rd('src/app.js');
const pick = re => { const m = app.match(re); assert.ok(m, 'missing in src/app.js: ' + re); return m[0]; };
const helpers = [/const paneKey = [^\n]*/, /const mkPane = [^\n]*/, /const TG = [^\n]*/, /const termGroups = [^\n]*/, /const allTerms = [^\n]*/,
  /const curTG = [^\n]*/, /function mergePaneTerms\(fromK, toK\) \{[\s\S]*?\n\}/, /const FSG = [^\n]*/, /const fileGroups = [^\n]*/, /const resetSudo = [\s\S]*?\} \} \};/].map(pick).join('\n');
const load = () => new Function(`const st = {}; const S = id => st[id] ||= { files: {} }; let panes = [], focusPane = 0;
  ${helpers}
  return { st, S, TG, termGroups, allTerms, curTG, mergePaneTerms, FSG, fileGroups, resetSudo, mkPane, setPanes: (p, f = 0) => { panes = p; focusPane = f; } };`)();
const view = name => { const a = app.indexOf(`function ${name}(`); assert.ok(a >= 0, name); const b = app.indexOf('\nfunction ', a + 10); return app.slice(a, b < 0 ? undefined : b); };

test('panes get distinct stable keys and terminal groups are per pane', () => {
  const h = load(); const a = h.mkPane('x', 'terminal'), b = h.mkPane('x', 'terminal');
  assert.ok(a.k && b.k && a.k !== b.k);
  const u = h.S('x'); const ga = h.TG(u, a.k), gb = h.TG(u, b.k);
  assert.notStrictEqual(ga, gb); assert.notStrictEqual(ga.terms, gb.terms); assert.strictEqual(h.TG(u, a.k), ga);
  ga.terms.push({ sid: 't1' }, { sid: 't2' }); ga.activeTerm = 't2'; gb.terms.push({ sid: 't3' }); gb.activeTerm = 't3';
  assert.deepStrictEqual(gb.terms.map(t => t.sid), ['t3']);
  assert.deepStrictEqual(h.allTerms(u).map(t => t.sid).sort(), ['t1', 't2', 't3']);
  h.setPanes([a, b], 1); assert.strictEqual(h.curTG('x'), gb); h.setPanes([a, b], 0); assert.strictEqual(h.curTG('x'), ga);
});
test('closing a pane moves its shells into the pane that stays (no lost sessions)', () => {
  const h = load(); const u = h.S('x'); const ga = h.TG(u, 'A'), gb = h.TG(u, 'B');
  ga.terms.push({ sid: 't1' }); ga.activeTerm = 't1'; gb.terms.push({ sid: 't2' }, { sid: 't3' }); gb.activeTerm = 't3'; gb.closing = [{ sid: 'z' }];
  h.mergePaneTerms('B', 'A');
  assert.deepStrictEqual(h.TG(u, 'A').terms.map(t => t.sid), ['t1', 't2', 't3']); assert.strictEqual(h.TG(u, 'A').activeTerm, 't1');
  assert.deepStrictEqual(h.TG(u, 'A').closing.map(t => t.sid), ['z']); assert.ok(!u.tg.B);
  h.mergePaneTerms('A', 'A'); assert.strictEqual(h.TG(u, 'A').terms.length, 3);
});
test('Use sudo / Use root are per pane, and a reconnect turns them off in every pane', () => {
  const h = load(); const u = h.S('x'); const ga = h.TG(u, 'A'), gb = h.TG(u, 'B');
  gb.termUseSudo = true; gb.termRoot = true; assert.strictEqual(ga.termUseSudo, false);
  const fa = h.FSG(u, 'A'), fb = h.FSG(u, 'B'); fa.f1.useSudo = true; fb.peer = 'x'; fb.f2.useSudo = true;
  const o = h.S('o'); const fo = h.FSG(o, 'A'); fo.peer = 'x'; fo.f2.useSudo = true; fo.f1.useSudo = true;
  h.resetSudo('x');
  assert.strictEqual(gb.termUseSudo, false); assert.strictEqual(gb.termRoot, false); assert.strictEqual(fa.f1.useSudo, false); assert.strictEqual(fb.f2.useSudo, false);
  assert.strictEqual(fo.f2.useSudo, false, 'peer pane on another server pointing at x'); assert.strictEqual(fo.f1.useSudo, true, 'other server untouched');
});
test('Files: two panes on one server keep their own folder and selection', () => {
  const h = load(); const u = h.S('x'); const a = h.FSG(u, 'A'), b = h.FSG(u, 'B');
  a.f1.cwd = '/'; b.f1.cwd = '/home/box'; assert.notStrictEqual(a.f1, b.f1); assert.strictEqual(h.FSG(u, 'A').f1.cwd, '/');
});
test('views only look up elements inside their own pane', () => {
  const vt = view('vTerminal');
  assert.doesNotMatch(vt, /\$\('#[\w-]+'\)/, 'vTerminal uses a document-wide $(\'#id\')');
  assert.doesNotMatch(vt, /\bu\.(terms|activeTermB?|termSplit|termFocus|termUseSudo|termRoot|newT|redrawTerms|search|pending\w+)\b/, 'terminal state must live on the pane group, not the server');
  assert.match(vt, /const g = TG\(u, p && p\.k\)/);
  assert.match(vt, /\$\('#th', v\)\.append\(node\)/);
  assert.match(vt, /panes\[focusPane\] === p/, 'only the focused pane takes keyboard focus');
  const vf = view('vFiles'); assert.doesNotMatch(vf, /\bu\.(f1|f2|peer)\b/); assert.match(vf, /FSG\(u, p && p\.k\)/);
  assert.match(app, /\[p\.tab\]\(s, u, \$\('#view', sec\), sec, p\)/, 'renderPane passes the pane to its view');
  assert.doesNotMatch(view('vForwards'), /\$\('#addF'\)/);
  assert.doesNotMatch(rd('src/health.js'), /\$\('#h(Run|Ref)'\)/);
  assert.doesNotMatch(rd('src/alerts.js'), /\$\('#a(Reset|Test)'\)/);
  assert.match(app, /panes\.push\(mkPane\(s\.id, 'terminal'\)\)/); assert.match(app, /mergePaneTerms\(gone && gone\.k, panes\[0\]\.k\)/);
  // clicking into the other pane must not redraw both panes (that swallowed the click and moved focus)
  assert.doesNotMatch(app, /pointerdown', \(\) => \{ if \(focusPane !== i\) \{ focusPane = i; renderSide\(\); renderMain\(\); \} \}/);
});
