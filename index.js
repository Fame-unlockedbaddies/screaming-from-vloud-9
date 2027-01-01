// Verify bot for Unlocked Baddies
// The owner uses /verify once. It posts a message with a Verify button in the verify channel. Players press it and type
// the code from Link Account in the game. The bot writes their Discord onto that code, the game saves it in their data,
// and the link is posted in your logs channel.
// Players can also press Unlink Account in the game. The bot sees that, takes the role away and posts who unlinked in the logs channel.
// Tickets: the owner uses /config to set them up. The bot needs Manage Channels and Manage Roles for that.
// Setup steps are in README.md. Secrets go in Render's Environment page (or .env on your own computer), never in here.
const http = require("node:http");

const env = (name) => (process.env[name] || "").trim();
const UNIVERSE_ID = env("UNIVERSE_ID") || "10774623686"; // Unlocked Baddies
const CODE_STORE = "DiscordLinkCodes"; // keep these two the same as in LinkAccountService in the game
const TOPIC = "DiscordLink";
const API = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}`;
const VERIFY_CHANNEL_ID = env("VERIFY_CHANNEL_ID") || "1587436226376499311"; // where the message with the button goes
const ROLE_ID = env("LINKED_ROLE_ID") || "1587453787616841748"; // everyone who is linked gets this role
const LINKS_STORE = "DiscordLinks"; // the bot's own list of who is linked, one entry per Discord ID
const UNLINK_STORE = "DiscordUnlinks", UNLINK_KEY = "Queue"; // the game leaves a note here when someone unlinks, same as in LinkAccountService
const UNLINK_EVERY = 20 * 1000; // how often the bot looks for new notes, in milliseconds
const GAME_LINK = "https://www.roblox.com/games/104711031343806";
const BUTTON = "verify-button", FORM = "verify-form"; // changing these breaks buttons that are already posted
const MAX_TRIES = 5; // codes one person can try...
const TRY_WINDOW = 10 * 60 * 1000; // ...in this many milliseconds
const PINK = 0xff5fc8, RED = 0xff4d4d;

const WRONG = "That code is wrong or has run out. Open **Link Account** in the game to see your current code.";
const USED = "That code has already been used. If it was yours, please make a ticket.";

const robloxHeaders = () => ({ "x-api-key": env("ROBLOX_API_KEY"), "content-type": "application/json" });
const web = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(15000), ...options });
const tries = new Map();

function tooMany(id, now = Date.now()) {
  const recent = (tries.get(id) || []).filter((t) => now - t < TRY_WINDOW);
  if (recent.length >= MAX_TRIES) return true;
  recent.push(now);
  tries.set(id, recent);
  return false;
}

// ---------- linking ----------
// Returns { text, linked }: what to tell the person, and who was linked if it worked.
async function useCode(typed, discord) {
  const letters = String(typed).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (letters.length !== 8) return { text: "That isn't a full code. It looks like `ABCD-EFGH`." };
  const url = `${API}/data-stores/${CODE_STORE}/entries/${letters.slice(0, 4)}-${letters.slice(4)}`;

  const found = await web(url, { headers: robloxHeaders() });
  if (found.status === 404) return { text: WRONG };
  if (!found.ok) throw new Error(`Reading the code failed: ${found.status} ${await found.text()}`);
  const entry = await found.json();
  const value = entry.value;
  if (!value || !value.UserId) return { text: WRONG };
  if (value.Discord) {
    if (value.Discord.Id !== discord.id) return { text: USED };
    // Someone who unlinked must not get the role back with their old code.
    const justUsed = Date.now() / 1000 - (Number(value.ClaimedAt) || 0) < 30 * 60;
    const current = await linkOf(discord.id);
    if (current ? current.RobloxId !== String(value.UserId) : !justUsed) return { text: "That code has already been used. Open **Link Account** in the game to see your current code." };
    return { text: "You are already linked with this code. Go back in the game to see it.", already: { robloxId: String(value.UserId), robloxName: String(value.UserName) } };
  }
  if (Date.now() / 1000 > value.Expires) return { text: "That code has run out. Open **Link Account** in the game to get a new one." };

  // The etag makes Roblox refuse this if someone else used the code a moment ago, so only the first person counts.
  if (!entry.etag) throw new Error("Roblox sent no etag, so the code was not used");
  const saved = await web(url, {
    method: "PATCH",
    headers: robloxHeaders(),
    body: JSON.stringify({
      etag: entry.etag,
      value: { ...value, Discord: { Id: discord.id, Name: discord.username }, ClaimedAt: Math.floor(Date.now() / 1000) },
      users: entry.users,
      attributes: entry.attributes,
    }),
  });
  if (saved.status === 409 || saved.status === 412) return { text: USED };
  if (!saved.ok) throw new Error(`Saving the link failed: ${saved.status} ${await saved.text()}`);

  // Read it back to be sure it really is this person.
  const check = await web(url, { headers: robloxHeaders() });
  if (check.ok && (await check.json()).value?.Discord?.Id !== discord.id) return { text: USED };

  // Tell the game right away. If this fails, it still shows the next time they open the menu.
  try {
    const told = await web(`${API}:publishMessage`, {
      method: "POST",
      headers: robloxHeaders(),
      body: JSON.stringify({ topic: TOPIC, message: String(value.UserId) }),
    });
    if (!told.ok) console.warn("Telling the game failed:", told.status, await told.text());
  } catch (e) {
    console.warn("Telling the game failed:", e.message);
  }
  return {
    text: `Linked! Your Discord is now connected to **${value.UserName}** on Roblox.`,
    linked: { robloxId: String(value.UserId), robloxName: String(value.UserName) },
  };
}

// ---------- the role for linked people ----------
// Who this Discord is linked to now, or nothing if it is not linked.
async function linkOf(discordId) {
  const r = await web(`${API}/data-stores/${LINKS_STORE}/entries/${discordId}`, { headers: robloxHeaders() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Reading who is linked failed: ${r.status} ${await r.text()}`);
  const value = (await r.json()).value;
  return value?.RobloxId ? value : null;
}

async function rememberLink(discordId, linked) {
  const r = await web(`${API}/data-stores/${LINKS_STORE}/entries/${discordId}?allowMissing=true`, {
    method: "PATCH",
    headers: robloxHeaders(),
    body: JSON.stringify({ value: { RobloxId: linked.robloxId, RobloxName: linked.robloxName, SavedAt: Math.floor(Date.now() / 1000) }, users: linked.robloxId ? [`users/${linked.robloxId}`] : [] }),
  });
  if (!r.ok) throw new Error(`Saving to the list of linked people failed: ${r.status} ${await r.text()}`);
}

async function listEntries(store) {
  const ids = [];
  let page = "";
  do {
    const r = await web(`${API}/data-stores/${store}/entries?maxPageSize=100${page && `&pageToken=${encodeURIComponent(page)}`}`, { headers: robloxHeaders() });
    if (r.status === 404) return ids; // nothing has been saved there yet
    if (!r.ok) throw new Error(`Listing who is linked failed: ${r.status} ${await r.text()}`);
    const body = await r.json();
    for (const e of body.dataStoreEntries || []) ids.push(e.id || e.path.split("/").pop());
    page = body.nextPageToken || "";
  } while (page);
  return ids;
}

// What stops the bot giving the role, or nothing if it can.
async function roleProblem(guild) {
  const role = await guild.roles.fetch(ROLE_ID).catch(() => null);
  if (!role) return `I can't find the role ${ROLE_ID} in this server.`;
  const me = await guild.members.fetchMe();
  if (!me.permissions.has("ManageRoles")) return "I need the **Manage Roles** permission to give the linked role.";
  if (me.roles.highest.comparePositionTo(role) <= 0) return `Move my role above **${role.name}** in Server Settings > Roles, or I can't give it.`;
}

// true if they got it now, false if they already had it or are not in the server
async function giveRole(guild, discordId, checkFirst = false) {
  const member = await guild.members.fetch({ user: discordId, force: true }).catch((e) => {
    if (e.code === 10007 || e.code === 10013) return null; // not in the server
    throw e;
  });
  if (!member || member.roles.cache.has(ROLE_ID)) return false;
  if (checkFirst && !(await linkOf(discordId))) return false; // they unlinked
  await member.roles.add(ROLE_ID, "Linked their Roblox account");
  return true;
}

// true if they had it and it is gone now
async function takeRole(guild, discordId) {
  const member = await guild.members.fetch({ user: discordId, force: true }).catch((e) => {
    if (e.code === 10007 || e.code === 10013) return null; // not in the server
    throw e;
  });
  if (!member || !member.roles.cache.has(ROLE_ID)) return false;
  await member.roles.remove(ROLE_ID, "Unlinked their Roblox account");
  return true;
}

// People who linked before the bot kept a list: find them once from the used codes.
async function addOlderLinks(known) {
  if (known.has("OLDER-LINKS-ADDED")) return;
  for (const id of await listEntries(CODE_STORE)) {
    const r = await web(`${API}/data-stores/${CODE_STORE}/entries/${encodeURIComponent(id)}`, { headers: robloxHeaders() });
    if (r.status !== 404 && !r.ok) throw new Error(`Reading the code failed: ${r.status} ${await r.text()}`);
    const value = r.ok && (await r.json()).value;
    if (value?.Discord?.Id && !known.has(value.Discord.Id)) {
      await rememberLink(value.Discord.Id, { robloxId: String(value.UserId), robloxName: String(value.UserName) });
      known.add(value.Discord.Id);
    }
    await pause(250); // the game shares these limits, so go slowly
  }
  await rememberLink("OLDER-LINKS-ADDED", { robloxId: "", robloxName: "" });
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
let sweeping = false;
async function giveMissingRoles(guild) {
  if (sweeping) return;
  sweeping = true;
  try {
    const problem = await roleProblem(guild);
    if (problem) return console.error("PROBLEM WITH THE LINKED ROLE:", problem);
    const known = new Set(await listEntries(LINKS_STORE));
    await addOlderLinks(known);
    let given = 0;
    for (const id of known) {
      if (!/^\d+$/.test(id)) continue;
      try {
        if (await giveRole(guild, id, true)) given++;
      } catch (e) {
        console.error(`Could not give ${id} the role:`, e.message);
      }
      await pause(250);
    }
    console.log(`Checked everyone who is linked, ${given} got the role now`);
  } catch (e) {
    console.error("Could not check who is missing the role:", explain(e.message));
  } finally {
    sweeping = false;
  }
}

// ---------- what went wrong, in plain words ----------
function explain(message) {
  const status = Number(/failed: (\d{3})/.exec(message)?.[1]);
  const saving = message.startsWith("Saving");
  if (status === 401) return "Roblox does not accept ROBLOX_API_KEY. It was copied wrong, turned off, or has expired. Paste the key into Render again, or make a new one.";
  if (status === 403 && message.startsWith("Listing")) return "ROBLOX_API_KEY is missing a permission. On the key, universe-datastores needs `universe-datastores.objects:list` for Unlocked Baddies.";
  if (status === 403) return `ROBLOX_API_KEY is missing a permission. On the key, universe-datastores needs ${saving ? "\`universe-datastores.objects:update\` and \`universe-datastores.control:create\`" : "\`universe-datastores.objects:read\` (not \`versions:read\`)"} for Unlocked Baddies.`;
  if (status === 429) return "Roblox says there are too many requests. Wait a minute.";
  if (status >= 500) return "Roblox is having problems. Try again later.";
  return message.slice(0, 300);
}

// Looks up a code that cannot exist: "not found" means the key can read. Saving is only tested when someone really links.
async function checkRobloxKey() {
  try {
    const r = await web(`${API}/data-stores/${CODE_STORE}/entries/KEY-TEST`, { headers: robloxHeaders() });
    if (r.ok || r.status === 404) return console.log("The Roblox key can read codes");
    console.error("PROBLEM WITH THE ROBLOX KEY:", explain(`Reading the code failed: ${r.status} ${await r.text()}`), `(${r.status})`);
  } catch (e) {
    console.error("Could not check the Roblox key:", e.message);
  }
}

// ---------- the logs channel ----------
async function headshot(robloxId) {
  try {
    const r = await web(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${robloxId}&size=150x150&format=Png`);
    return r.ok ? (await r.json()).data?.[0]?.imageUrl : undefined;
  } catch {
    return undefined; // the log still works without a picture
  }
}

// Never put the code itself in here.
const logLink = (linked, discord) => postLog("Account linked", PINK, linked, discord);

async function postLog(title, color, linked, discord, more = []) {
  const picture = await headshot(linked.robloxId);
  const body = JSON.stringify({
    username: "Account Links",
    allowed_mentions: { parse: [] }, // shows who it is without pinging them
    embeds: [{
      title,
      color,
      fields: [
        { name: "Roblox", value: `[Open profile](https://www.roblox.com/users/${linked.robloxId}/profile)\n\`${linked.robloxName}\`\nID: \`${linked.robloxId}\``, inline: true },
        { name: "Discord", value: `<@${discord.id}>\n\`${discord.username}\`\nID: \`${discord.id}\``, inline: true },
        ...more,
      ],
      thumbnail: picture ? { url: picture } : undefined,
      footer: { text: "Unlocked Baddies" },
      timestamp: new Date().toISOString(),
    }],
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await web(env("LINK_LOG_WEBHOOK_URL"), { method: "POST", headers: { "content-type": "application/json" }, body });
    if (r.ok) return true;
    if (r.status !== 429 && r.status < 500) throw new Error(`Discord said ${r.status} to the log webhook. Check LINK_LOG_WEBHOOK_URL.`);
    const wait = Number(r.headers.get("retry-after")) || attempt;
    await new Promise((done) => setTimeout(done, Math.min(wait, 30) * 1000));
  }
  throw new Error("The log webhook did not work after 3 tries");
}

// ---------- people who unlinked in the game ----------
const unlinkEntry = () => `${API}/data-stores/${UNLINK_STORE}/entries/${UNLINK_KEY}`;
const roleResults = new Map(); // what happened to the role, kept in case the log has to be tried again
const finished = new Set(); // notes that are completely done
let checkingUnlinks = false, unlinksPausedUntil = 0;

async function readUnlinks() {
  const r = await web(unlinkEntry(), { headers: robloxHeaders() });
  if (r.status === 404) return { notes: [] }; // nobody has unlinked yet
  if (!r.ok) throw new Error(`Reading who unlinked failed: ${r.status} ${await r.text()}`);
  const entry = await r.json();
  return { entry, notes: Array.isArray(entry.value) ? entry.value : [] };
}

async function handleUnlink(guild, note) {
  const discordId = String(note.DiscordId), robloxId = String(note.UserId);
  if (!/^\d{15,21}$/.test(discordId) || !/^\d+$/.test(robloxId)) return console.warn("Skipped an unlink that does not look right:", note.Id);

  // If this Discord is linked again, or to another account, it keeps the role.
  const current = await linkOf(discordId);
  const unlinkedAt = Number(note.UnlinkedAt) || Math.floor(Date.now() / 1000);
  const stale = current && current.RobloxId === robloxId && (Number(current.SavedAt) || 0) < unlinkedAt; // the game could not take it off the list
  if (stale) await rememberLink(discordId, { robloxId: "", robloxName: "" });
  let role = "Kept, this Discord is still linked to an account";
  if (!current || stale) {
    try {
      role = (await takeRole(guild, discordId)) ? "Removed" : "They did not have it";
    } catch (e) {
      role = `Could not remove it. ${(await roleProblem(guild).catch(() => null)) || e.message}`;
    }
  }

  if (role === "Removed") roleResults.set(note.Id, role);
  role = roleResults.get(note.Id) || role;

  const more = [{ name: "Unlinked", value: `<t:${unlinkedAt}:f>`, inline: true }, { name: "Linked role", value: role.slice(0, 1000), inline: true }];
  if (Number(note.LinkedAt)) more.unshift({ name: "Was linked since", value: `<t:${Number(note.LinkedAt)}:f>`, inline: true });
  await postLog("Account unlinked", RED, { robloxId, robloxName: String(note.UserName || "unknown") }, { id: discordId, username: String(note.DiscordName || "unknown") }, more);
  console.log(`Unlinked Roblox ${robloxId} from Discord ${discordId}`);
}

// Takes the finished notes off the list. The etag makes Roblox refuse it if someone unlinked at the same moment, then it tries again.
async function clearUnlinks() {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const { entry, notes } = await readUnlinks();
    const left = notes.filter((note) => !finished.has(note?.Id));
    if (!entry || left.length === notes.length) return;
    const r = await web(unlinkEntry(), {
      method: "PATCH",
      headers: robloxHeaders(),
      body: JSON.stringify({ etag: entry.etag, value: left, users: entry.users, attributes: entry.attributes }),
    });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 412) throw new Error(`Saving who unlinked failed: ${r.status} ${await r.text()}`);
    await pause(500 * attempt);
  }
}

async function checkUnlinks(guild) {
  if (checkingUnlinks || Date.now() < unlinksPausedUntil) return;
  checkingUnlinks = true;
  try {
    const { notes } = await readUnlinks();
    let problem;
    for (const note of notes) {
      if (!note?.Id || finished.has(note.Id)) continue;
      try {
        await handleUnlink(guild, note);
        finished.add(note.Id);
      } catch (e) {
        problem = e; // it stays on the list and is tried again later
      }
    }
    if (notes.some((note) => finished.has(note?.Id))) await clearUnlinks();
    if (problem) throw problem;
  } catch (e) {
    unlinksPausedUntil = Date.now() + 2 * 60 * 1000;
    console.error("Could not finish with who unlinked, trying again in 2 minutes:", explain(e.message));
  } finally {
    checkingUnlinks = false;
  }
}

// ---------- tickets ----------
// The owner uses /config to design the tickets message, pick the ticket types, and pick who can answer them.
// Everything picked there is saved in Roblox, next to the links, so it is still there after Render restarts the bot.
// Who made a ticket and what type it is are in the channel's topic, so old tickets keep working too.
const TICKET_STORE = "DiscordTickets", TICKET_KEY = "Config";
const TICKET_RIGHTS = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AttachFiles", "EmbedLinks"]; // what people get inside a ticket
const MAX_TYPES = 20;
const COLORS = { Pink: PINK, Red: 0xff4d4d, Orange: 0xff9f43, Gold: 0xf1c40f, Green: 0x57f287, Blue: 0x3498db, Purple: 0x9b59b6, White: 0xffffff, Black: 0x1e1f22 };

// The ready-made types. They can all be changed in /config. {user} turns into the person who made the ticket.
const preset = (key, name, about, message, on = true) => ({ key, name, about, message, on, roles: [], categoryId: "" });
const ticketDefaults = () => ({
  embed: {
    title: "Tickets",
    description: "Need help from the team? Press the button below and pick what it is about. The bot makes a private channel that only you and staff can see.",
    footer: "Unlocked Baddies", color: PINK, image: "", thumbnail: "", button: "Claim Ticket",
  },
  roles: [], // these roles can see and type in every ticket
  ping: true,
  channelId: "", messageId: "",
  types: [
    preset("creator", "Content Creator", "Apply for content creator or ask about it", "Hi {user}, thanks for your interest in being a content creator. Please send:\n\n**1.** Your Roblox username\n**2.** Links to your channels\n**3.** Your followers and average views\n**4.** How often you post"),
    preset("exploit", "Exploit", "Report someone who is exploiting", "Hi {user}, thanks for reporting this. Please send:\n\n**1.** The exploiter's Roblox username\n**2.** What they were doing\n**3.** When it happened\n**4.** A video or screenshots"),
    preset("staff", "Staff", "Apply for staff or talk to the staff team", "Hi {user}, if you want to apply for staff, please send:\n\n**1.** Your Roblox username and timezone\n**2.** Any staff experience you have\n**3.** How active you can be\n**4.** Why you want to join the team\n\nIf it is about something else, tell us what you need."),
    preset("moderation", "Moderation", "Report a member or appeal a punishment", "Hi {user}, tell us if this is a **report** or an **appeal**, then send:\n\n**1.** Who it is about\n**2.** What happened, and when\n**3.** Any proof you have"),
    preset("data", "Missing Data", "Items, cash or stats went missing in the game", "Hi {user}, sorry about that. Please send:\n\n**1.** Your Roblox username\n**2.** What is missing\n**3.** When you last had it\n**4.** Any screenshots or videos\n\nStaff will never ask for your password."),
    preset("linking", "Account Linking", "Help with /verify and linking your account", "Hi {user}, please send your Roblox username and tell us what goes wrong when you link your account.\n\nDo not post your link code or your password here."),
    preset("support", "General Support", "Anything else", "Hi {user}, tell us what you need help with and staff will answer as soon as they can."),
    preset("bug", "Bug Report", "Something in the game is broken", "Hi {user}, please send:\n\n**1.** What is broken\n**2.** How to make it happen\n**3.** Your device\n**4.** A video or screenshot", false),
    preset("purchase", "Purchase Help", "You bought something and did not get it", "Hi {user}, please send:\n\n**1.** Your Roblox username\n**2.** What you bought, and when\n**3.** A screenshot of the purchase from your Roblox transactions page", false),
  ],
});

// ----- saving -----
let ticketsNow = null, ticketsLoading = null, ticketsQueue = Promise.resolve();
const ticketsUrl = `${API}/data-stores/${TICKET_STORE}/entries/${TICKET_KEY}`;

function ticketConfig() {
  if (ticketsNow) return Promise.resolve(ticketsNow);
  ticketsLoading ??= (async () => {
    const r = await web(ticketsUrl, { headers: robloxHeaders() });
    if (r.status !== 404 && !r.ok) throw new Error(`Reading the ticket settings failed: ${r.status} ${await r.text()}`);
    const saved = (r.ok && (await r.json()).value) || {}; // 404 means nothing has been changed yet
    const start = ticketDefaults(), types = Array.isArray(saved.types) ? saved.types : [];
    const missing = start.types.filter((t) => !types.some((s) => s.key === t.key));
    return (ticketsNow = {
      ...start, ...saved,
      roles: Array.isArray(saved.roles) ? saved.roles : [],
      embed: { ...start.embed, ...saved.embed },
      types: [...types.map((t) => ({ ...t, roles: Array.isArray(t.roles) ? t.roles : [] })), ...missing],
    });
  })().finally(() => { ticketsLoading = null; });
  return ticketsLoading;
}

// Changes are saved one after the other, and only count once Roblox has them.
function changeTickets(change) {
  const run = ticketsQueue.catch(() => {}).then(async () => {
    const next = structuredClone(await ticketConfig());
    change(next);
    const r = await web(`${ticketsUrl}?allowMissing=true`, { method: "PATCH", headers: robloxHeaders(), body: JSON.stringify({ value: next }) });
    if (!r.ok) throw new Error(`Saving the ticket settings failed: ${r.status} ${await r.text()}`);
    return (ticketsNow = next);
  });
  ticketsQueue = run;
  return run;
}

// ----- small helpers -----
const isOwner = (i) => i.user.id === i.guild?.ownerId || i.user.id === env("OWNER_ID");
const row = (...components) => ({ type: 1, components });
const button = (custom_id, label, style = 2) => ({ type: 2, style, label, custom_id });
const textBox = (custom_id, label, value, max_length, long = false, required = true) => row({ type: 4, custom_id, label, style: long ? 2 : 1, max_length, required, ...(value ? { value } : {}) });
const realRoles = (guild, ids) => [...new Set(ids)].filter((id) => id !== guild.id && guild.roles.cache.has(id));
const typeOf = (cfg, key) => cfg.types.find((t) => t.key === key);

// The channel, or nothing if it was deleted. Any other problem is an error, so the bot never makes a second one by accident.
const findChannel = async (guild, id) => id ? guild.channels.fetch(id).catch((e) => {
  if (e.code === 10003) return null;
  throw e;
}) : null;

function explainTicket(e) {
  if (e.code === 50013 || e.code === 50001) return "Discord says I don't have permission. I need **Manage Channels** and **Manage Roles** in Server Settings > Roles, and I must be able to see the category the ticket goes in.";
  if (e.code === 30013) return "This server has the most channels Discord allows (500). Delete some old tickets.";
  return explain(String(e.message));
}

async function ticketProblem(guild) {
  const me = await guild.members.fetchMe();
  const names = { ManageChannels: "Manage Channels", ManageRoles: "Manage Roles", ViewChannel: "View Channels", SendMessages: "Send Messages", ReadMessageHistory: "Read Message History", AttachFiles: "Attach Files", EmbedLinks: "Embed Links" };
  const missing = Object.keys(names).filter((name) => !me.permissions.has(name)).map((name) => `**${names[name]}**`);
  if (missing.length) return `My role needs ${missing.join(", ")} in Server Settings > Roles.`;
}

// ----- what people see -----
function ticketPanel(cfg) {
  const { embed } = cfg, on = cfg.types.filter((t) => t.on);
  return {
    embeds: [{
      title: embed.title, description: embed.description, color: embed.color,
      fields: on.length ? [{ name: "What you can make a ticket for", value: on.map((t) => `**${t.name}**${t.about ? `: ${t.about}` : ""}`).join("\n").slice(0, 1024) }] : [],
      image: embed.image ? { url: embed.image } : undefined,
      thumbnail: embed.thumbnail ? { url: embed.thumbnail } : undefined,
      footer: embed.footer ? { text: embed.footer } : undefined,
    }],
    components: [row(button("tk:claim", embed.button, 3))],
  };
}

const ticketWelcome = (cfg, type, userId) => ({
  title: `${type.name} Ticket`, color: cfg.embed.color,
  description: type.message.replaceAll("{user}", `<@${userId}>`),
  footer: cfg.embed.footer ? { text: cfg.embed.footer } : undefined,
});

// ----- making a ticket -----
const opening = new Set(); // people whose ticket is being made right now
const ticketInfo = (channel) => {
  const found = /^Ticket \| .* \| (\S+) \| (\d+)$/.exec(channel?.topic || "");
  return found && { key: found[1], userId: found[2] };
};
const ticketOpen = (channel, userId) => Boolean(channel.permissionOverwrites.cache.get(userId)?.allow.has("ViewChannel"));
const isTicketStaff = (i) => isOwner(i) || i.member.permissions.has("ManageChannels")
  || i.channel.permissionOverwrites.cache.some((o) => o.type === 0 && o.allow.has("SendMessages") && i.member.roles.cache.has(o.id));
const nameFor = (user) => user.username.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "") || user.id;

// The category for this type. The bot makes it the first time, and makes another one when it is full (Discord allows 50 channels in one).
let categoryQueue = Promise.resolve();
function categoryFor(guild, key) {
  const run = categoryQueue.catch(() => {}).then(async () => {
    const type = typeOf(await ticketConfig(), key);
    const room = (c) => c?.type === 4 && guild.channels.cache.filter((x) => x.parentId === c.id).size < 50;
    const saved = await findChannel(guild, type.categoryId);
    if (room(saved)) return saved;
    const name = `${type.name} Tickets`;
    const category = guild.channels.cache.find((c) => c.name === name && room(c)) || await guild.channels.create({
      name, type: 4,
      permissionOverwrites: [{ id: guild.id, type: 0, deny: ["ViewChannel"] }, { id: guild.client.user.id, type: 1, allow: ["ViewChannel"] }],
    });
    await changeTickets((c) => { const t = typeOf(c, key); if (t) t.categoryId = category.id; }).catch((e) => console.error(explain(e.message))); // the ticket still works, it finds the category by name next time
    return category;
  });
  categoryQueue = run;
  return run;
}

async function openTicket(i, key) {
  if (opening.has(i.user.id)) return "Your ticket is already being made.";
  opening.add(i.user.id);
  try {
    const cfg = await ticketConfig(), type = typeOf(cfg, key), { guild, user } = i;
    if (!type?.on) return "That ticket type is not open right now.";
    const old = guild.channels.cache.find((c) => {
      const info = ticketInfo(c);
      return info?.userId === user.id && info.key === key && ticketOpen(c, user.id);
    });
    if (old) return `You already have a ${type.name} ticket: <#${old.id}>`;
    if (tooMany(`ticket:${user.id}`)) return "You made a lot of tickets. Wait 10 minutes and try again.";

    const problem = await ticketProblem(guild);
    if (problem) throw new Error(problem);
    const category = await categoryFor(guild, key);
    const roles = realRoles(guild, [...cfg.roles, ...type.roles]);
    const channel = await guild.channels.create({
      name: `ticket-${nameFor(user)}`.slice(0, 100), type: 0, parent: category.id,
      topic: `Ticket | ${type.name} | ${key} | ${user.id}`,
      permissionOverwrites: [
        { id: guild.id, type: 0, deny: ["ViewChannel"] },
        { id: guild.client.user.id, type: 1, allow: TICKET_RIGHTS },
        { id: user.id, type: 1, allow: TICKET_RIGHTS },
        ...roles.map((id) => ({ id, type: 0, allow: TICKET_RIGHTS })),
      ],
    });
    const ping = cfg.ping ? roles : [];
    await channel.send({
      content: [`<@${user.id}>`, ...ping.map((id) => `<@&${id}>`)].join(" ").slice(0, 2000),
      allowedMentions: { users: [user.id], roles: ping.slice(0, 100) },
      embeds: [ticketWelcome(cfg, type, user.id)],
      components: [row(button("tk:close", "Close Ticket", 4))],
    });
    console.log(`Made a ${type.name} ticket for ${user.id}`);
    return `Your ticket is ready: <#${channel.id}>`;
  } finally {
    opening.delete(i.user.id);
  }
}

// Each of these returns what the person sees. Only they can see it.
const ticketActions = {
  async claim() {
    const on = (await ticketConfig()).types.filter((t) => t.on);
    if (!on.length) return "Tickets are closed right now.";
    return {
      content: "What is your ticket about?",
      components: [row({ type: 3, custom_id: "tk:pick", placeholder: "Pick one", options: on.map((t) => ({ label: t.name, value: t.key, description: t.about || undefined })) })],
    };
  },
  pick: (i) => openTicket(i, i.values[0]),

  async close(i) {
    const info = ticketInfo(i.channel);
    if (!info) return "This is not a ticket channel.";
    if (i.user.id !== info.userId && !isTicketStaff(i)) return "Only staff and the person who made this ticket can close it.";
    if (!ticketOpen(i.channel, info.userId)) return "This ticket is already closed.";
    return { content: "Close this ticket? Staff can still read it and open it again.", components: [row(button("tk:closeyes", "Yes, close it", 4))] };
  },
  async closeyes(i) {
    const info = ticketInfo(i.channel);
    if (!info || (i.user.id !== info.userId && !isTicketStaff(i))) return "You can't close this.";
    if (!ticketOpen(i.channel, info.userId)) return "This ticket is already closed.";
    await i.channel.permissionOverwrites.edit(info.userId, { ViewChannel: false, SendMessages: false }, { type: 1 });
    await i.channel.send({
      allowedMentions: { parse: [] },
      embeds: [{ title: "Ticket closed", description: `Closed by <@${i.user.id}>. <@${info.userId}> can't see it anymore.`, color: RED }],
      components: [row(button("tk:reopen", "Open Again"), button("tk:delete", "Delete Ticket", 4))],
    });
    renameTicket(i.channel, "closed");
    return "The ticket is closed.";
  },
  async reopen(i) {
    const info = ticketInfo(i.channel);
    if (!info || !isTicketStaff(i)) return "Only staff can do this.";
    if (ticketOpen(i.channel, info.userId)) return "This ticket is already open.";
    await i.channel.permissionOverwrites.edit(info.userId, Object.fromEntries(TICKET_RIGHTS.map((name) => [name, true])), { type: 1 });
    await i.channel.send({ content: `<@${info.userId}> your ticket was opened again by <@${i.user.id}>.`, allowedMentions: { users: [info.userId] }, components: [row(button("tk:close", "Close Ticket", 4))] });
    renameTicket(i.channel, "ticket");
    return "The ticket is open again.";
  },
  async delete(i) {
    if (!ticketInfo(i.channel) || !isTicketStaff(i)) return "Only staff can do this.";
    return { content: "Delete this channel and every message in it? This can't be undone.", components: [row(button("tk:deleteyes", "Yes, delete it", 4))] };
  },
  async deleteyes(i) {
    if (!ticketInfo(i.channel) || !isTicketStaff(i)) return "Only staff can do this.";
    await i.channel.delete(`Ticket deleted by ${i.user.username}`);
  },
};

// Discord only allows 2 renames every 10 minutes, so nothing waits for this.
function renameTicket(channel, word) {
  channel.setName(channel.name.replace(/^(ticket|closed)-/, `${word}-`)).catch((e) => console.warn("Could not rename the ticket:", e.message));
}

// ----- /config -----
function homePage(cfg, guild, problem) {
  const on = cfg.types.filter((t) => t.on), everywhere = realRoles(guild, cfg.roles);
  const quiet = on.filter((t) => !realRoles(guild, [...cfg.roles, ...t.roles]).length);
  const posted = cfg.messageId ? `Posted in <#${cfg.channelId}>. Press **Update message** to show your latest changes there.` : "Not posted yet. Press **Post message** and I make the category and the tickets channel.";
  return {
    embeds: [{
      title: "Ticket setup", color: problem ? RED : cfg.embed.color,
      description: "Only you can see this. Everything you pick is saved right away.",
      fields: [
        ...(problem ? [{ name: "Fix this first", value: problem }] : []),
        { name: "Tickets message", value: posted },
        { name: "Roles in every ticket", value: everywhere.map((id) => `<@&${id}>`).join(" ") || "None picked" },
        { name: "Ticket types that are on", value: on.map((t) => `**${t.name}**${realRoles(guild, t.roles).length ? ` (+${realRoles(guild, t.roles).length} extra roles)` : ""}`).join("\n").slice(0, 1024) || "None" },
        ...(quiet.length ? [{ name: "Nobody can answer these yet", value: `Pick roles for: ${quiet.map((t) => t.name).join(", ")}`.slice(0, 1024) }] : []),
      ],
    }],
    components: [
      row({ type: 6, custom_id: "tk:cfg:roles", placeholder: "Roles that can see and type in every ticket", min_values: 0, max_values: 10, default_values: everywhere.slice(0, 10).map((id) => ({ id, type: "role" })) }),
      row({ type: 3, custom_id: "tk:cfg:types", placeholder: "Which ticket types are on", min_values: 0, max_values: cfg.types.length, options: cfg.types.map((t) => ({ label: t.name, value: t.key, default: t.on })) }),
      row({ type: 3, custom_id: "tk:cfg:edit", placeholder: "Change one ticket type", options: cfg.types.map((t) => ({ label: t.name, value: t.key, description: t.on ? "On" : "Off" })) }),
      row(button("tk:cfg:design", "Design the embed", 1), button("tk:cfg:add", "Add your own type"), button("tk:cfg:ping", `Ping roles: ${cfg.ping ? "on" : "off"}`), button("tk:cfg:post", cfg.messageId ? "Update message" : "Post message", 3)),
    ],
  };
}

function typePage(cfg, guild, type) {
  const category = guild.channels.cache.get(type.categoryId), roles = realRoles(guild, type.roles);
  return {
    embeds: [
      {
        title: `${type.name} tickets`, color: cfg.embed.color,
        description: `These are **${type.on ? "on" : "off"}**. The first menu is for roles that only get this type, on top of the roles that get every ticket. Changes count for new tickets.`,
        fields: [{ name: "Category", value: category ? `<#${category.id}>` : `I make one called **${type.name} Tickets** at the first ticket, or pick your own below.` }],
      },
      { ...ticketWelcome(cfg, type, guild.client.user.id), author: { name: "Preview of the message in the ticket" } },
    ],
    components: [
      row({ type: 6, custom_id: `tk:cfg:typeroles:${type.key}`, placeholder: `Roles that can type in ${type.name} tickets`.slice(0, 150), min_values: 0, max_values: 10, default_values: roles.slice(0, 10).map((id) => ({ id, type: "role" })) }),
      row({ type: 8, custom_id: `tk:cfg:category:${type.key}`, channel_types: [4], placeholder: "Category the tickets go in", min_values: 0, max_values: 1, default_values: category ? [{ id: category.id, type: "channel" }] : [] }),
      row(button(`tk:cfg:words:${type.key}`, "Edit words", 1), button(`tk:cfg:toggle:${type.key}`, type.on ? "Turn off" : "Turn on"), ...(type.own ? [button(`tk:cfg:remove:${type.key}`, "Delete this type", 4)] : []), button("tk:cfg:home", "Back")),
    ],
  };
}

const designPage = (cfg) => ({
  embeds: [{ title: "Design the embed", color: cfg.embed.color, description: `This is what people see in the tickets channel. The button says **${cfg.embed.button}**. Go back and press **${cfg.messageId ? "Update" : "Post"} message** when you like it.` }, ticketPanel(cfg).embeds[0]],
  components: [
    row({ type: 3, custom_id: "tk:cfg:color", placeholder: "Colour", options: Object.entries(COLORS).map(([label, color]) => ({ label, value: String(color), default: color === cfg.embed.color })) }),
    row(button("tk:cfg:embedwords", "Edit words", 1), button("tk:cfg:embedlook", "Pictures and own colour", 1), button("tk:cfg:reset", "Start over"), button("tk:cfg:home", "Back")),
  ],
});

const typeForm = (id, title, type = {}) => ({
  custom_id: id, title,
  components: [
    textBox("name", "Name", type.name, 40),
    textBox("about", "Short line in the list", type.about, 90, false, false),
    textBox("message", "Message in the ticket ({user} tags them)", type.message, 2000, true),
  ],
});

// The buttons that open a form.
const configForms = {
  add: () => typeForm("tk:cfg:new", "Add your own ticket type"),
  words: (cfg, key) => typeForm(`tk:cfg:savewords:${key}`, "Edit this ticket type", typeOf(cfg, key)),
  embedwords: ({ embed }) => ({
    custom_id: "tk:cfg:saveembed", title: "Words in the embed",
    components: [textBox("title", "Title", embed.title, 200), textBox("description", "Text", embed.description, 2000, true), textBox("footer", "Small text at the bottom", embed.footer, 200, false, false), textBox("button", "Text on the button", embed.button, 80)],
  }),
  embedlook: ({ embed }) => ({
    custom_id: "tk:cfg:savelook", title: "Pictures and colour",
    components: [textBox("color", "Colour code, like #FF5FC8", `#${embed.color.toString(16).padStart(6, "0").toUpperCase()}`, 7), textBox("image", "Big picture link (https, can be empty)", embed.image, 1000, false, false), textBox("thumbnail", "Small corner picture link (can be empty)", embed.thumbnail, 1000, false, false)],
  }),
};

// The other buttons, the menus and the filled in forms. Each one saves and says which page to show: a type, "design" or home.
const configActions = {
  home: () => ({}),
  design: () => ({ page: "design" }),
  edit: (i) => ({ page: i.values[0] }),
  roles: async (i) => { await changeTickets((c) => { c.roles = i.values.filter((id) => id !== i.guild.id); }); return { note: i.values.includes(i.guild.id) ? "I left out @everyone, or the whole server could read the tickets." : "" }; },
  types: async (i) => { await changeTickets((c) => c.types.forEach((t) => { t.on = i.values.includes(t.key); })); return {}; },
  ping: async () => { await changeTickets((c) => { c.ping = !c.ping; }); return {}; },
  post: postTicketPanel,

  typeroles: async (i, key) => { await changeTickets((c) => { typeOf(c, key).roles = i.values.filter((id) => id !== i.guild.id); }); return { page: key, note: i.values.includes(i.guild.id) ? "I left out @everyone, or the whole server could read the tickets." : "" }; },
  category: async (i, key) => { await changeTickets((c) => { typeOf(c, key).categoryId = i.values[0] || ""; }); return { page: key }; },
  toggle: async (i, key) => { await changeTickets((c) => { const t = typeOf(c, key); t.on = !t.on; }); return { page: key }; },
  remove: async (i, key) => { await changeTickets((c) => { c.types = c.types.filter((t) => t.key !== key || !t.own); }); return { note: "Deleted that type. Tickets that are already made stay." }; },
  new: async (i) => {
    const key = `own${Date.now().toString(36)}`;
    if ((await ticketConfig()).types.length >= MAX_TYPES) return { note: `You can have ${MAX_TYPES} types at most.` };
    await changeTickets((c) => c.types.push({ ...preset(key, ...typeWords(i)), own: true }));
    return { page: key, note: "Added. Now pick the roles for it." };
  },
  savewords: async (i, key) => { await changeTickets((c) => { const [name, about, message] = typeWords(i); Object.assign(typeOf(c, key), { name, about, message }); }); return { page: key }; },

  color: async (i) => { await changeTickets((c) => { c.embed.color = Number(i.values[0]); }); return { page: "design" }; },
  reset: async () => { await changeTickets((c) => { c.embed = ticketDefaults().embed; }); return { page: "design" }; },
  saveembed: async (i) => {
    const [title, description, footer, label] = ["title", "description", "footer", "button"].map((id) => i.fields.getTextInputValue(id).trim());
    if (!title || !description || !label) return { page: "design", note: "The title, text and button can't be empty. Nothing was changed." };
    await changeTickets((c) => Object.assign(c.embed, { title, description, footer, button: label }));
    return { page: "design" };
  },
  savelook: async (i) => {
    const [color, image, thumbnail] = ["color", "image", "thumbnail"].map((id) => i.fields.getTextInputValue(id).trim());
    if (!/^#?[0-9a-f]{6}$/i.test(color)) return { page: "design", note: "That colour does not look right. Use a code like `#FF5FC8`. Nothing was changed." };
    if ([image, thumbnail].some((url) => url && !(URL.canParse(url) && url.startsWith("https://")))) return { page: "design", note: "Picture links must start with `https://`. Nothing was changed." };
    await changeTickets((c) => Object.assign(c.embed, { color: parseInt(color.replace("#", ""), 16), image, thumbnail }));
    return { page: "design" };
  },
};

function typeWords(i) {
  const [name, about, message] = ["name", "about", "message"].map((id) => i.fields.getTextInputValue(id).trim());
  return [name || "Ticket", about, message || "Hi {user}, tell us what you need help with."];
}

// Makes the category and the tickets channel if they are not there, then posts the message or updates the one that is there.
async function postTicketPanel(i) {
  const cfg = await ticketConfig(), { guild } = i;
  const problem = await ticketProblem(guild);
  if (problem) return {}; // the page shows it
  if (!cfg.types.some((t) => t.on)) return { note: "Turn on at least one ticket type first." };

  let channel = await findChannel(guild, cfg.channelId);
  if (!channel) {
    const me = await guild.members.fetchMe();
    const category = guild.channels.cache.find((c) => c.type === 4 && c.name === "Tickets") || await guild.channels.create({ name: "Tickets", type: 4 });
    channel = await guild.channels.create({
      name: "tickets", type: 0, parent: category.id, topic: "Press the button to make a ticket",
      permissionOverwrites: [
        { id: guild.id, type: 0, deny: ["SendMessages", "AddReactions", "CreatePublicThreads", "CreatePrivateThreads"].filter((name) => me.permissions.has(name)) },
        { id: guild.client.user.id, type: 1, allow: TICKET_RIGHTS },
      ],
    });
    await changeTickets((c) => { c.channelId = channel.id; c.messageId = ""; }); // saved first, so trying again does not make a second channel
  }
  const old = cfg.messageId && channel.id === cfg.channelId && await channel.messages.fetch({ message: cfg.messageId, force: true }).catch((e) => {
    if (e.code === 10008) return null; // the message was deleted
    throw e;
  });
  const message = old ? await old.edit(ticketPanel(cfg)) : await channel.send(ticketPanel(cfg));
  await changeTickets((c) => { c.channelId = channel.id; c.messageId = message.id; });
  return { note: `${old ? "Updated" : "Posted"} in <#${channel.id}>.` };
}

async function showConfig(i, { page, note } = {}) {
  const cfg = await ticketConfig(), type = page && typeOf(cfg, page);
  const view = page === "design" ? designPage(cfg) : type ? typePage(cfg, i.guild, type) : homePage(cfg, i.guild, await ticketProblem(i.guild));
  await i.editReply({ content: note || "", allowedMentions: { parse: [] }, ...view });
}

async function onConfig(i, action, key) {
  if (!isOwner(i)) return await i.reply({ content: "Only the owner can use this.", flags: 64 });
  if (configForms[action]) {
    const cfg = await ticketConfig();
    if (key && !typeOf(cfg, key)) return await i.reply({ content: "That type was deleted. Use /config again.", flags: 64 });
    return await i.showModal(configForms[action](cfg, key));
  }
  await (action ? i.deferUpdate() : i.deferReply({ flags: 64 }));
  if (!action) return await showConfig(i);
  if (key && !typeOf(await ticketConfig(), key)) return await showConfig(i, { note: "That type was deleted." });
  await showConfig(i, await configActions[action]?.(i, key));
}

async function onTicket(i) {
  try {
    const [, action, sub, key] = (i.customId || "tk:cfg").split(":");
    if (action === "cfg") return await onConfig(i, sub, key);
    if (!ticketActions[action]) return;
    const followUp = ["pick", "closeyes", "deleteyes"].includes(action); // these are on a message only they can see, so it changes that one
    await (followUp ? i.deferUpdate() : i.deferReply({ flags: 64 }));
    const answer = await ticketActions[action](i);
    if (answer) await i.editReply(typeof answer === "string" ? { content: answer, components: [] } : answer);
  } catch (e) {
    console.error("Ticket problem:", explainTicket(e));
    const content = isOwner(i) ? `Something went wrong. **Why (only you see this):** ${explainTicket(e)}` : "Something went wrong. Please try again in a minute, or tell staff.";
    await (i.deferred || i.replied ? i.followUp({ content, flags: 64 }) : i.reply({ content, flags: 64 })).catch(() => {});
  }
}

// ---------- the bot ----------
function checkVariables() {
  const missing = ["DISCORD_TOKEN", "GUILD_ID", "ROBLOX_API_KEY", "LINK_LOG_WEBHOOK_URL"].filter((name) => !env(name));
  if (missing.length) throw new Error(`These variables are missing: ${missing.join(", ")}`);
  if (!/^\d{15,21}$/.test(env("GUILD_ID"))) throw new Error("GUILD_ID should be only numbers (right click your server > Copy Server ID)");
  if (!/^\d{15,21}$/.test(VERIFY_CHANNEL_ID)) throw new Error("VERIFY_CHANNEL_ID should be only numbers");
  if (!/^https:\/\/([a-z]+\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(env("LINK_LOG_WEBHOOK_URL"))) throw new Error("LINK_LOG_WEBHOOK_URL does not look like a Discord webhook link");
}

// ---------- the message with the Verify button ----------
// Everything it says is here, so change the words here.
function panel() {
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: "Verify your account",
      description: "Link your Discord to your Roblox account in **Unlocked Baddies**. It takes less than a minute.",
      color: PINK,
      fields: [
        {
          name: "How to verify",
          value: [
            `**1.** Join [Unlocked Baddies](${GAME_LINK}) on Roblox.`,
            "**2.** Press **Link Account** at the top of your screen to see your code.",
            "**3.** Come back here, press **Verify** below and type your code, like `ABCD-EFGH`.",
            "**4.** Wait for the bot to say you are linked. Only you can see its answer.",
          ].join("\n"),
        },
        {
          name: "Why link your account?",
          value: [
            "• Shows staff this account is really yours",
            "• Helps staff if your data goes missing",
            "• While you are linked, nobody else can link to it",
            `• You get the <@&${ROLE_ID}> role in this server`,
          ].join("\n"),
        },
        {
          name: "How your data is used",
          value: "We save your Discord ID and username, the Roblox account you linked it to, and the date you linked. Staff use this to check an account is yours, and keep a record of when you linked and unlinked. Linking does not change your items, cash or stats.",
        },
        {
          name: "Keep your code private",
          value: "Never post your code in chat or give it to anyone, even if they say they are staff. It works once and runs out after 30 minutes. We will never ask for your password.",
        },
        {
          name: "Want to unlink?",
          value: "Open **Link Account** in the game and press **Unlink Account**. You lose the role, and you can link again with a new code.",
        },
        {
          name: "Need help?",
          value: "If your code was used by someone else, please make a ticket.",
        },
      ],
      footer: { text: "Unlocked Baddies" },
    }],
    components: [{ type: 1, components: [
      { type: 2, style: 3, label: "Verify", custom_id: BUTTON },
      { type: 2, style: 5, label: "Play Unlocked Baddies", url: GAME_LINK },
    ] }],
  };
}

// What opens when someone presses Verify.
const form = () => ({
  custom_id: FORM,
  title: "Verify your account",
  components: [{ type: 1, components: [{
    type: 4, custom_id: "code", style: 1, label: "Your code from Link Account in the game",
    placeholder: "ABCD-EFGH", min_length: 8, max_length: 20, required: true,
  }] }],
});

// The game's first thumbnail, or nothing if Roblox does not answer.
async function gameBanner() {
  try {
    const r = await web(`https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${UNIVERSE_ID}&countPerUniverse=1&defaults=true&size=768x432&format=Png`);
    const url = r.ok && (await r.json()).data?.[0]?.thumbnails?.[0]?.imageUrl;
    const picture = url && (await web(url));
    return picture && picture.ok ? Buffer.from(await picture.arrayBuffer()) : undefined;
  } catch {
    return undefined;
  }
}

async function postPanel(i) {
  if (i.user.id !== i.guild?.ownerId && i.user.id !== env("OWNER_ID")) return await i.editReply("Only the owner can use this.");
  const channel = await i.client.channels.fetch(VERIFY_CHANNEL_ID).catch(() => null);
  const can = channel && channel.permissionsFor(i.client.user);
  const missing = ["ViewChannel", "SendMessages", "EmbedLinks"].filter((name) => !can?.has(name));
  if (missing.length) return await i.editReply(`I can't post in <#${VERIFY_CHANNEL_ID}>. Give me **View Channel**, **Send Messages** and **Embed Links** there, then try again.`);
  const message = panel();
  const banner = can.has("AttachFiles") && (await gameBanner());
  if (banner) {
    message.files = [{ attachment: banner, name: "banner.png" }];
    message.embeds[0].image = { url: "attachment://banner.png" };
  }
  await channel.send(message);
  const problem = await roleProblem(i.guild);
  await i.editReply(`Posted in <#${VERIFY_CHANNEL_ID}>.${banner ? "" : " It has no banner picture, because I need **Attach Files** there or Roblox did not answer."}${problem ? ` **Role problem:** ${problem}` : ""}`);
  giveMissingRoles(i.guild);
}

async function submitCode(i) {
  if (tooMany(i.user.id)) return await i.editReply("Too many tries. Wait 10 minutes and try again.");
  const { text, linked, already } = await useCode(i.fields.getTextInputValue("code"), i.user);
  let extra = "";
  if (linked || already) { // the link itself still counts if any of this fails
    await rememberLink(i.user.id, linked || already).catch((e) => console.error(explain(e.message)));
    try {
      if (await giveRole(i.guild, i.user.id)) extra = `\nYou also got the <@&${ROLE_ID}> role.`;
    } catch (e) {
      console.error("Could not give the role:", (await roleProblem(i.guild).catch(() => null)) || e.message);
      extra = "\nI couldn't give you your role yet. You will get it once staff fix it.";
    }
  }
  if (linked) {
    console.log(`Linked Roblox ${linked.robloxId} to Discord ${i.user.id}`);
    logLink(linked, i.user).catch((e) => console.error("Logging the link failed:", e.message)); // the link itself still counts
  }
  await i.editReply(text + extra);
}

async function onInteraction(i) {
  if (i.customId?.startsWith("tk:") || (i.isChatInputCommand() && i.commandName === "config")) return await onTicket(i);
  try {
    if (i.isButton() && i.customId === BUTTON) return await i.showModal(form());
  } catch (e) {
    return console.error("Could not open the form:", e.message);
  }
  const action = i.isChatInputCommand() && i.commandName === "verify" ? postPanel : i.isModalSubmit() && i.customId === FORM ? submitCode : null;
  if (!action) return;
  try {
    await i.deferReply({ flags: 64 }); // 64 = only they can see the answer
  } catch (e) {
    return console.error("Could not answer in time:", e.message);
  }
  try {
    await action(i);
  } catch (e) {
    console.error(e.message);
    const owner = i.user.id === i.guild?.ownerId || i.user.id === env("OWNER_ID"); // only the owner sees the reason
    await i.editReply(owner ? `Something went wrong. **Why (only you see this):** ${explain(e.message)}` : "Something went wrong. Please try again in a minute.").catch(() => {});
  }
}

async function start() {
  checkVariables();
  const { Client, Events, GatewayIntentBits, InteractionContextType, SlashCommandBuilder } = require("discord.js");
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  // Render's web services need something that answers on PORT. It only says if the bot is online.
  if (env("PORT")) {
    http.createServer((_, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(client.isReady() ? "The verify bot is online" : "The verify bot is starting");
    }).listen(Number(env("PORT")), "0.0.0.0");
  }

  client.once(Events.ClientReady, async () => {
    try {
      const command = new SlashCommandBuilder()
        .setName("verify")
        .setDescription("Owner only: post the message with the Verify button")
        .setContexts(InteractionContextType.Guild)
        .setDefaultMemberPermissions(0); // hides it from everyone who is not an admin
      const guild = await client.guilds.fetch(env("GUILD_ID"));
      await guild.commands.create(command);
      await guild.commands.create(new SlashCommandBuilder()
        .setName("config")
        .setDescription("Owner only: set up the tickets")
        .setContexts(InteractionContextType.Guild)
        .setDefaultMemberPermissions(0));
      for (const old of (await guild.commands.fetch()).values()) { // commands this bot used to have
        if (["link", "instruct"].includes(old.name) && old.applicationId === client.user.id) await old.delete();
      }
      console.log(`${client.user.tag} is online and /verify and /config are ready in ${guild.name}`);
      ticketConfig().catch((e) => console.error("Could not read the ticket settings:", explain(e.message)));
      giveMissingRoles(guild);
      setInterval(() => giveMissingRoles(guild), 60 * 60 * 1000); // also catches people who left and came back
      checkUnlinks(guild); // also anyone who unlinked while the bot was off
      setInterval(() => checkUnlinks(guild), UNLINK_EVERY);
    } catch (e) {
      console.error("Could not add the commands. Is the bot in your server, and is GUILD_ID right?", e.message);
      process.exit(1);
    }
  });
  client.on(Events.Error, (e) => console.error("Discord connection problem:", e.message));

  client.on(Events.InteractionCreate, onInteraction);

  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => client.destroy().finally(() => process.exit(0)));
  checkRobloxKey();
  await client.login(env("DISCORD_TOKEN"));
}

module.exports = { ticketConfig, changeTickets, checkUnlinks, giveMissingRoles, onInteraction, checkRobloxKey, panel, form, useCode, tooMany, logLink, checkVariables };
if (require.main === module) start().catch((e) => { console.error("The bot could not start:", e.message); process.exit(1); });
