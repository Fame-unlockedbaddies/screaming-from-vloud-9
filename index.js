// Verify bot for Unlocked Baddies
// Players type /link with the code from Link Account in the game. The bot writes their Discord onto that code,
// the game saves it in their data, and the link is posted in your logs channel.
// Setup steps are in README.md. Secrets go in Render's Environment page (or .env on your own computer), never in here.
const http = require("node:http");

const env = (name) => (process.env[name] || "").trim();
const UNIVERSE_ID = env("UNIVERSE_ID") || "10774623686"; // Unlocked Baddies
const CODE_STORE = "DiscordLinkCodes"; // keep these two the same as in LinkAccountService in the game
const TOPIC = "DiscordLink";
const API = `https://apis.roblox.com/cloud/v2/universes/${UNIVERSE_ID}`;
const MAX_TRIES = 5; // codes one person can try...
const TRY_WINDOW = 10 * 60 * 1000; // ...in this many milliseconds
const PINK = 0xff5fc8;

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
    return { text: value.Discord.Id === discord.id ? "You already used this code. Go back in the game to see it linked." : USED };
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
async function logLink(linked, discord) {
  const picture = await headshot(linked.robloxId);
  const body = JSON.stringify({
    username: "Account Links",
    allowed_mentions: { parse: [] }, // shows who it is without pinging them
    embeds: [{
      title: "Account linked",
      color: PINK,
      fields: [
        { name: "Roblox", value: `[Open profile](https://www.roblox.com/users/${linked.robloxId}/profile)\n\`${linked.robloxName}\`\nID: \`${linked.robloxId}\``, inline: true },
        { name: "Discord", value: `<@${discord.id}>\n\`${discord.username}\`\nID: \`${discord.id}\``, inline: true },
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

// ---------- the bot ----------
function checkVariables() {
  const missing = ["DISCORD_TOKEN", "GUILD_ID", "ROBLOX_API_KEY", "LINK_LOG_WEBHOOK_URL"].filter((name) => !env(name));
  if (missing.length) throw new Error(`These variables are missing: ${missing.join(", ")}`);
  if (!/^\d{15,21}$/.test(env("GUILD_ID"))) throw new Error("GUILD_ID should be only numbers (right click your server > Copy Server ID)");
  if (!/^https:\/\/([a-z]+\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(env("LINK_LOG_WEBHOOK_URL"))) throw new Error("LINK_LOG_WEBHOOK_URL does not look like a Discord webhook link");
}

async function start() {
  checkVariables();
  const { Client, Events, GatewayIntentBits, InteractionContextType, MessageFlags, SlashCommandBuilder } = require("discord.js");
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
        .setName("link")
        .setDescription("Link your Roblox account to your Discord")
        .setContexts(InteractionContextType.Guild)
        .addStringOption((o) => o.setName("code").setDescription("The code from Link Account in the game").setRequired(true).setMaxLength(20));
      const guild = await client.guilds.fetch(env("GUILD_ID"));
      await guild.commands.create(command);
      console.log(`${client.user.tag} is online and /link is ready in ${guild.name}`);
    } catch (e) {
      console.error("Could not add /link. Is the bot in your server, and is GUILD_ID right?", e.message);
      process.exit(1);
    }
  });
  client.on(Events.Error, (e) => console.error("Discord connection problem:", e.message));

  client.on(Events.InteractionCreate, async (i) => {
    if (!i.isChatInputCommand() || i.commandName !== "link") return;
    try {
      await i.deferReply({ flags: MessageFlags.Ephemeral }); // only they can see the answer
    } catch (e) {
      return console.error("Could not answer in time:", e.message);
    }
    try {
      if (tooMany(i.user.id)) return await i.editReply("Too many tries. Wait 10 minutes and try again.");
      const { text, linked } = await useCode(i.options.getString("code"), i.user);
      if (linked) {
        console.log(`Linked Roblox ${linked.robloxId} to Discord ${i.user.id}`);
        logLink(linked, i.user).catch((e) => console.error("Logging the link failed:", e.message)); // the link itself still counts
      }
      await i.editReply(text);
    } catch (e) {
      console.error(e.message);
      await i.editReply("Something went wrong. Please try again in a minute.").catch(() => {});
    }
  });

  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => client.destroy().finally(() => process.exit(0)));
  await client.login(env("DISCORD_TOKEN"));
}

module.exports = { useCode, tooMany, logLink, checkVariables };
if (require.main === module) start().catch((e) => { console.error("The bot could not start:", e.message); process.exit(1); });
