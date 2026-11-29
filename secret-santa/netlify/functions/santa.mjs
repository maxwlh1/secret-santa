// Shared backend for the Secret Santa site.
// All data lives in Netlify Blobs, so every visitor sees the same exchange.
// The draw never leaves the server: a participant only receives their own match.
import { getStore } from '@netlify/blobs';
import { createHmac, randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

const SIZE = 9;
const MAX_WISHES = 30;
const MAX_TRIES = 5;
const LOCK_MS = 5 * 60 * 1000;

export const config = { path: '/api/santa' };

class Fail extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const store = () => getStore({ name: 'secret-santa', consistency: 'strong' });

// Every wish, PIN and guess is its own entry, so people saving at the same moment
// never overwrite each other.
const pinKey = (group, i) => `pin/${group.id}/${i}`;
const wishPrefix = (group, i) => `wish/${group.id}/${i}/`;
const NO_PIN = { v: '', secret: null };

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const hashSecret = (secret) => {
  const salt = randomBytes(16).toString('hex');
  return { salt, hash: scryptSync(secret, salt, 32).toString('hex') };
};
const matches = (secret, saved) =>
  timingSafeEqual(scryptSync(secret, saved.salt, 32), Buffer.from(saved.hash, 'hex'));

// Each attempt is recorded BEFORE the secret is checked, so parallel guessing can't skip the limit.
async function guard(name, check, wrongMessage) {
  const s = store();
  const now = Date.now();
  const windowNo = Math.floor(now / LOCK_MS);
  const prefix = `tries/${name}/${windowNo}/`;
  const attempt = prefix + randomUUID();
  await s.set(attempt, '1');
  const { blobs } = await s.list({ prefix });
  // If the list can't even show this attempt it is incomplete, so don't trust it.
  if (!blobs.some((b) => b.key === attempt))
    throw new Fail(503, 'busy', 'Lots of elves are busy at once. Please try again.');
  if (blobs.length > MAX_TRIES) {
    const mins = Math.max(1, Math.ceil(((windowNo + 1) * LOCK_MS - now) / 60000));
    throw new Fail(429, 'locked', `Too many wrong tries. Wait ${mins} minute${mins === 1 ? '' : 's'}.`);
  }
  // 422 rather than 403: Netlify's dev server re-runs a request that returns 403.
  if (!check()) throw new Fail(422, 'wrong', wrongMessage);
  await removeAll(prefix);
}

async function removeAll(prefix) {
  const s = store();
  const { blobs } = await s.list({ prefix });
  await Promise.all(blobs.map((b) => s.delete(b.key)));
}

const sign = (group, i, v) => createHmac('sha256', group.key).update(`${group.id}.${i}.${v}`).digest('hex');
const validToken = (group, i, pin, token) => {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return false;
  return timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(sign(group, i, pin.v), 'hex'));
};

const text = (value, max) =>
  String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

function cleanNames(raw) {
  if (!Array.isArray(raw) || raw.length !== SIZE) throw new Fail(400, 'names', `Enter all ${SIZE} names.`);
  const names = raw.map((n) => text(n, 32));
  if (names.some((n) => !n)) throw new Fail(400, 'names', `Enter all ${SIZE} names.`);
  if (new Set(names.map((n) => n.toLowerCase())).size !== SIZE)
    throw new Fail(400, 'names', 'Each name must be different.');
  return names;
}

const isWishId = (id) => typeof id === 'string' && /^[A-Za-z0-9-]{8,40}$/.test(id);

function cleanWish(raw) {
  const title = text(raw?.t, 90);
  if (!title) throw new Fail(400, 'wish', 'Give your wish a name.');
  const id = isWishId(raw.id) ? raw.id : randomUUID();
  return { id, at: Date.now(), t: title, pr: text(raw.pr, 24), u: text(raw.u, 600), nt: text(raw.nt, 120) };
}

// One random loop through everybody: nobody draws themselves, no closed pairs.
function drawNames() {
  const order = [...Array(SIZE).keys()];
  for (let i = SIZE - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const a = new Array(SIZE);
  order.forEach((giver, k) => (a[giver] = order[(k + 1) % SIZE]));
  return a;
}

const isValidDraw = (a) =>
  Array.isArray(a) && a.length === SIZE && new Set(a).size === SIZE &&
  a.every((to, from) => Number.isInteger(to) && to >= 0 && to < SIZE && to !== from);

const loadGroup = () => store().get('group', { type: 'json' });
const loadPin = async (group, i) => (await store().get(pinKey(group, i), { type: 'json' })) || NO_PIN;
const newPinRecord = (pin) => ({ v: randomUUID(), secret: pin ? hashSecret(pin) : null });

async function loadWishes(group, i) {
  const s = store();
  const { blobs } = await s.list({ prefix: wishPrefix(group, i) });
  const wishes = await Promise.all(blobs.map((b) => s.get(b.key, { type: 'json' })));
  return wishes.filter(Boolean).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

// What a visitor is allowed to see. `session` adds that person's private details.
async function snapshot(session) {
  const group = await loadGroup();
  if (!group) return { group: null };
  const [pins, { blobs }] = await Promise.all([
    Promise.all(group.names.map((_, i) => loadPin(group, i))),
    store().list({ prefix: `wish/${group.id}/` }),
  ]);
  const counts = new Array(SIZE).fill(0);
  blobs.forEach((b) => (counts[Number(b.key.split('/')[2])] += 1));
  const out = {
    group: {
      id: group.id,
      budget: group.budget,
      date: group.date,
      draw: group.draw,
      members: group.names.map((name, i) => ({ name, hasPin: Boolean(pins[i].secret), wishes: counts[i] })),
    },
  };
  const i = session?.index;
  if (Number.isInteger(i) && pins[i] && validToken(group, i, pins[i], session.token)) {
    const to = group.a[i];
    const [mine, theirs] = await Promise.all([loadWishes(group, i), loadWishes(group, to)]);
    out.me = {
      index: i,
      hasPin: Boolean(pins[i].secret),
      wishes: mine,
      match: { index: to, name: group.names[to], wishes: theirs },
    };
  }
  return out;
}

async function requireGroup(groupId) {
  const group = await loadGroup();
  if (!group || group.id !== groupId) throw new Fail(409, 'changed', 'The exchange changed. Refreshing.');
  return group;
}

function requireIndex(i) {
  if (!Number.isInteger(i) || i < 0 || i >= SIZE) throw new Fail(400, 'person', 'Unknown participant.');
  return i;
}

async function requireOrganizer(group, password) {
  await guard(
    `${group.id}/organiser`,
    () => matches(String(password ?? '').slice(0, 100), group.organizer),
    'Wrong organiser password.'
  );
}

async function requireSession(body) {
  const group = await requireGroup(body.groupId);
  const i = requireIndex(body.index);
  if (!validToken(group, i, await loadPin(group, i), body.token))
    throw new Fail(401, 'session', 'Please unlock your page again.');
  return { group, i };
}

// Organiser edits to the group itself; refuses to overwrite a change made meanwhile.
async function updateGroup(groupId, change) {
  const s = store();
  const found = await s.getWithMetadata('group', { type: 'json' });
  if (!found || found.data.id !== groupId) throw new Fail(409, 'changed', 'The exchange changed.');
  change(found.data);
  const { modified } = await s.setJSON('group', found.data, { onlyIfMatch: found.etag });
  if (!modified) throw new Fail(409, 'changed', 'Someone else just saved. Please try again.');
}

// Writes a PIN only if nobody else has changed it since `found` was read.
async function writePin(group, i, pin, found) {
  const record = newPinRecord(pin);
  const { modified } = await store().setJSON(
    pinKey(group, i), record, found ? { onlyIfMatch: found.etag } : { onlyIfNew: true });
  if (!modified) throw new Fail(409, 'changed', 'A PIN was just set for this name.');
  return record;
}

const actions = {
  async sync(body) {
    return snapshot(body);
  },

  async create(body) {
    const names = cleanNames(body.names);
    const password = String(body.password ?? '');
    if (password.length < 6 || password.length > 100)
      throw new Fail(400, 'password', 'Choose an organiser password of at least 6 characters.');
    const imported = body.imported;
    const group = {
      id: randomUUID(),
      key: randomBytes(32).toString('hex'),
      names,
      budget: text(body.budget, 24),
      date: text(body.date, 28),
      a: imported && isValidDraw(imported.a) ? imported.a : drawNames(),
      draw: 1,
      organizer: hashSecret(password),
    };
    // Wishlists carried over from an old-style group link are written first,
    // so they are already there the moment the group appears.
    if (imported && Array.isArray(imported.members)) {
      const writes = [];
      names.forEach((_, i) => {
        const old = imported.members[i] || {};
        (Array.isArray(old.w) ? old.w : [])
          .filter((w) => text(w?.t, 90))
          .slice(0, MAX_WISHES)
          .forEach((w, n) => {
            const wish = { ...cleanWish(w), at: n };
            writes.push(store().setJSON(wishPrefix(group, i) + wish.id, wish));
          });
        if (/^\d{4}$/.test(old.p || '')) writes.push(store().setJSON(pinKey(group, i), newPinRecord(old.p)));
      });
      await Promise.all(writes);
    }
    const { modified } = await store().setJSON('group', group, { onlyIfNew: true });
    if (!modified) throw new Fail(409, 'exists', 'Someone has already set up this exchange.');
    return snapshot();
  },

  async login(body) {
    const group = await requireGroup(body.groupId);
    const i = requireIndex(body.index);
    const found = await store().getWithMetadata(pinKey(group, i), { type: 'json' });
    let record = found?.data || NO_PIN;
    if (record.secret) {
      const pin = String(body.pin ?? '');
      if (!pin) throw new Fail(401, 'pin-needed', 'Enter your PIN.');
      await guard(
        `${group.id}/${i}`,
        () => /^\d{4}$/.test(pin) && matches(pin, record.secret),
        'Wrong PIN. Try again.'
      );
    } else if (body.newPin) {
      if (!/^\d{4}$/.test(body.newPin)) throw new Fail(400, 'pin', 'A PIN is exactly 4 digits.');
      record = await writePin(group, i, body.newPin, found);
    }
    const token = sign(group, i, record.v);
    return { token, ...(await snapshot({ index: i, token })) };
  },

  async addWish(body) {
    const { group, i } = await requireSession(body);
    const wish = cleanWish(body.wish);
    const key = wishPrefix(group, i) + wish.id;
    const { blobs } = await store().list({ prefix: wishPrefix(group, i) });
    if (!blobs.some((b) => b.key === key)) {
      if (blobs.length >= MAX_WISHES) throw new Fail(400, 'full', `A wishlist holds ${MAX_WISHES} wishes.`);
      await store().setJSON(key, wish);
    }
    return snapshot(body);
  },

  async removeWish(body) {
    const { group, i } = await requireSession(body);
    if (isWishId(body.wishId)) await store().delete(wishPrefix(group, i) + body.wishId);
    return snapshot(body);
  },

  // newPin of '' removes the PIN.
  async setPin(body) {
    const { group, i } = await requireSession(body);
    const pin = String(body.newPin ?? '');
    if (pin && !/^\d{4}$/.test(pin)) throw new Fail(400, 'pin', 'A PIN is exactly 4 digits.');
    const record = newPinRecord(pin);
    await store().setJSON(pinKey(group, i), record);
    const token = sign(group, i, record.v);
    return { token, ...(await snapshot({ index: i, token })) };
  },

  async checkOrganizer(body) {
    await requireOrganizer(await requireGroup(body.groupId), body.password);
    return snapshot();
  },

  async saveDetails(body) {
    const group = await requireGroup(body.groupId);
    await requireOrganizer(group, body.password);
    const names = cleanNames(body.names);
    await updateGroup(group.id, (g) => {
      g.names = names;
      g.budget = text(body.budget, 24);
      g.date = text(body.date, 28);
    });
    return snapshot();
  },

  async redraw(body) {
    const group = await requireGroup(body.groupId);
    await requireOrganizer(group, body.password);
    await updateGroup(group.id, (g) => {
      g.a = drawNames();
      g.draw += 1;
    });
    return snapshot();
  },

  async resetPin(body) {
    const group = await requireGroup(body.groupId);
    await requireOrganizer(group, body.password);
    const i = requireIndex(body.index);
    await store().setJSON(pinKey(group, i), newPinRecord(''));
    await removeAll(`tries/${group.id}/${i}/`);
    return snapshot();
  },

  async deleteGroup(body) {
    const group = await requireGroup(body.groupId);
    await requireOrganizer(group, body.password);
    await store().delete('group');
    await Promise.all(['pin', 'wish', 'tries'].map((kind) => removeAll(`${kind}/${group.id}/`)));
    return { group: null };
  },
};

export default async (req) => {
  if (req.method !== 'POST') return reply({ error: 'method', message: 'Use POST.' }, 405);
  try {
    const raw = await req.text();
    if (raw.length > 200_000) throw new Fail(413, 'size', 'That is too much data.');
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Fail(400, 'json', 'Bad request.');
    }
    if (!body || !Object.hasOwn(actions, body.action)) throw new Fail(400, 'action', 'Bad request.');
    return reply(await actions[body.action](body));
  } catch (err) {
    if (err instanceof Fail) return reply({ error: err.code, message: err.message }, err.status);
    console.error(err);
    return reply({ error: 'server', message: 'Something went wrong on the server. Please try again.' }, 500);
  }
};
