// A faster drop-in for makefun-diff 1.0.0: run(input) returns make.fun's own patch of the input
// { old, new }, byte for byte as the reference returns it, computed with a leaner search.
//
// The rule this module answers to (the reference's own header states the same):
//   Lines are cut after every "\n" (a "\r" belongs to its line) and a last line with no "\n" is a
//   line too; two lines are equal only as whole code units, newline or its absence included. The
//   longest common prefix of the lines is kept, then the longest common suffix of what is left,
//   and between them Myers's greedy search runs: on each diagonal the path that reaches furthest
//   into the old text wins, a deletion beats an insertion that reaches the same point, no move
//   goes past either text's end, no edge diagonal is pruned, every run of equal lines is followed
//   to its end, and the first path to reach both ends is the script. The patch is the header line,
//   then hunks of change runs (deletions before insertions, up to 3 kept lines of context, runs
//   at most 6 kept lines apart sharing a hunk); a line that ends its text without a newline is
//   written with one and followed by a "%" line. Identical texts are the header line alone.
//
// How this one is faster: the reference rebuilds a path object and a history list at every step
// of the search. Here a step is a few integer reads and writes. The frontier is two rows of
// plain integers (the furthest old-line count reached per diagonal), each finished row is kept,
// and the winning script is walked back off those rows at the end: a diagonal's predecessor is
// recomputed with the same comparison that chose it going forward, and the snake that followed
// the step is exactly the gap between the step's landing point and the row's stored value.
// Lines are interned to integer ids per case, so every equality test in the scans and the
// search is an integer compare. Nothing is kept between cases: all state is built inside run().

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The patch's first word, and the kept lines of context a hunk shows around a change run. */
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/**
 * One text's lines as integer ids: the text is cut after every "\n" (found with indexOf, so no
 * intermediate strings are built beyond the lines themselves), each distinct line string is
 * stored once in `lineStr` under its id in `intern`, and the ids come back as a typed array.
 */
function tokenizeIntern(text, intern, lineStr) {
  const ids = [];
  const len = text.length;
  let start = 0;
  while (start < len) {
    const nl = text.indexOf('\n', start);
    let line;
    if (nl === -1) {
      line = text.slice(start);
      start = len;
    } else {
      line = text.slice(start, nl + 1);
      start = nl + 1;
    }
    let id = intern.get(line);
    if (id === undefined) {
      id = lineStr.length;
      intern.set(line, id);
      lineStr.push(line);
    }
    ids.push(id);
  }
  return Int32Array.from(ids);
}

/**
 * The edit script of the middle slices A (old ids) and B (new ids) as op codes, in order.
 * The search keeps, per level d and diagonal k = x - y, only the furthest count x of old lines
 * a path of d edits reaches on k (after its snake). A step onto k comes from k - 1 by a deletion
 * (x grows by one) or from k + 1 by an insertion (x unchanged); the candidate reaching further
 * into the old text wins, and the deletion wins a tie. A candidate is no candidate when its
 * source diagonal is dead or the step would move past the end of the text it consumes.
 */
function middleOps(A, B) {
  const N = A.length;
  const M = B.length;

  // Level 0: the path on diagonal 0 is its snake from the first lines.
  let x0 = 0;
  const lim0 = N < M ? N : M;
  while (x0 < lim0 && A[x0] === B[x0]) x0++;
  if (x0 >= N && x0 >= M) return new Uint8Array(N); // no edits: N keeps (and N === M)

  // Every finished row is kept for the walk back, each in its own small array: the two rows
  // in play stay cache-resident, which measured faster than one large flat buffer.
  const rows = [Int32Array.of(x0)];
  let prev = rows[0];
  let cur = null;
  let D = -1;
  let found = false;
  for (let d = 1; d <= N + M && !found; d++) {
    cur = new Int32Array(d + 1);
    let k = -d;
    for (let j = 0; j <= d; j++, k += 2) {
      let xDel = -1;
      let xIns = -1;
      if (j > 0) {
        const xp = prev[j - 1];
        if (xp >= 0 && xp < N) xDel = xp + 1;
      }
      if (j < d) {
        const xp = prev[j];
        if (xp >= 0 && xp - 1 - k < M) xIns = xp;
      }
      if (xDel < 0 && xIns < 0) {
        cur[j] = -1;
        continue;
      }
      let x = xDel >= xIns ? xDel : xIns;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) {
        x++;
        y++;
      }
      cur[j] = x;
      if (x >= N && y >= M) {
        D = d;
        found = true;
        break;
      }
    }
    rows.push(cur);
    prev = cur;
  }
  if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back off the stored rows. At level d on diagonal k the stored value
  // is the path's point after its snake; recomputing the step's two candidates from row d - 1
  // with the forward rule names the predecessor diagonal and the point the snake started from,
  // and the snake's length is the difference. The ops come out in reverse and are flipped.
  const rev = [];
  let k = N - M;
  let X = rows[D][(k + D) >> 1];
  for (let d = D; d >= 1; d--) {
    const prow = rows[d - 1];
    const j = (k + d) >> 1;
    let xDel = -1;
    let xIns = -1;
    if (j > 0) {
      const xp = prow[j - 1];
      if (xp >= 0 && xp < N) xDel = xp + 1;
    }
    if (j < d) {
      const xp = prow[j];
      if (xp >= 0 && xp - 1 - k < M) xIns = xp;
    }
    let preX;
    let op;
    if (xDel >= xIns) {
      preX = xDel;
      op = DELETE;
    } else {
      preX = xIns;
      op = INSERT;
    }
    for (let s = X - preX; s > 0; s--) rev.push(KEEP);
    rev.push(op);
    if (op === DELETE) {
      k -= 1;
      X = preX - 1;
    } else {
      k += 1;
      X = preX;
    }
  }
  for (let s = X; s > 0; s--) rev.push(KEEP);
  rev.reverse();
  return Uint8Array.from(rev);
}

/** A line as the patch writes it: the op and the line, plus a "%" line when it had no newline. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const lineStr = [];
  const a = tokenizeIntern(input.old, intern, lineStr);
  const b = tokenizeIntern(input.new, intern, lineStr);
  const n = a.length;
  const m = b.length;

  // The common prefix, then the common suffix of what is left.
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;

  const ops = middleOps(a.subarray(pre, n - suf), b.subarray(pre, m - suf));

  // The change runs: each a stretch of deletions and insertions between two kept lines,
  // at old line o and new line p, with its counts of each.
  const changes = [];
  let o = pre;
  let p = pre;
  let deleted = 0;
  let inserted = 0;
  let cur = null;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op === KEEP) {
      o++;
      p++;
      cur = null;
    } else if (op === DELETE) {
      if (cur === null) {
        cur = { o, p, dels: 0, ins: 0 };
        changes.push(cur);
      }
      cur.dels++;
      o++;
      deleted++;
    } else {
      if (cur === null) {
        cur = { o, p, dels: 0, ins: 0 };
        changes.push(cur);
      }
      cur.ins++;
      p++;
      inserted++;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prevC = h !== undefined ? h[h.length - 1] : undefined;
    if (prevC !== undefined && c.o - (prevC.o + prevC.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', lineStr[a[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', lineStr[a[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', lineStr[b[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', lineStr[a[at]]));
  }
  return out.join('');
}
