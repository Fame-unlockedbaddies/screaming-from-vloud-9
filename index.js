// Verify bot for Unlocked Baddies
// The owner uses /verify once. It posts a message with a Verify button in the verify channel. Players press it and type
// the code from Link Account in the game. The bot writes their Discord onto that code, the game saves it in their data,
// and the link is posted in your logs channel.
// Players can also press Unlink Account in the game. The bot sees that, takes the role away and posts who unlinked in the logs channel.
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
      for (const old of (await guild.commands.fetch()).values()) { // commands this bot used to have
        if (["link", "instruct"].includes(old.name) && old.applicationId === client.user.id) await old.delete();
      }
      console.log(`${client.user.tag} is online and /verify is ready in ${guild.name}`);
      giveMissingRoles(guild);
      setInterval(() => giveMissingRoles(guild), 60 * 60 * 1000); // also catches people who left and came back
      checkUnlinks(guild); // also anyone who unlinked while the bot was off
      setInterval(() => checkUnlinks(guild), UNLINK_EVERY);
    } catch (e) {
      console.error("Could not add /verify. Is the bot in your server, and is GUILD_ID right?", e.message);
      process.exit(1);
    }
  });
  client.on(Events.Error, (e) => console.error("Discord connection problem:", e.message));

  client.on(Events.InteractionCreate, onInteraction);

  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => client.destroy().finally(() => process.exit(0)));
  checkRobloxKey();
  await client.login(env("DISCORD_TOKEN"));
}

module.exports = { checkUnlinks, giveMissingRoles, onInteraction, checkRobloxKey, panel, form, useCode, tooMany, logLink, checkVariables };
if (require.main === module) start().catch((e) => { console.error("The bot could not start:", e.message); process.exit(1); });
