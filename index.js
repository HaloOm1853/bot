/**
 * AFK Voice Bot v2.1.0 - FINAL STABLE
 * =====================================
 * - Anti "operation was aborted"
 * - Deteksi otomatis jika UDP diblokir hosting
 * - Auto coba 2x sebelum menyerah
 * - Pesan error jelas & mudah dipahami
 * - Persistence: ingat channel walau bot restart
 * - Exponential backoff reconnect
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");

const {
  Client,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionsBitField,
  ChannelType,
} = require("discord.js");

const {
  joinVoiceChannel,
  getVoiceConnection,
  VoiceConnectionStatus,
  entersState,
} = require("@discordjs/voice");

// ============================================================
// 1. INISIALISASI SODIUM (WAJIB UNTUK VOICE)
// ============================================================
const sodium = require("libsodium-wrappers");
let sodiumReady = false;
sodium.ready.then(() => {
  sodiumReady = true;
  console.log("✅ libsodium siap");
}).catch((err) => {
  console.error("❌ Gagal inisialisasi libsodium:", err.message);
});

// ============================================================
// 2. KONFIGURASI
// ============================================================
const CONFIG = {
  token: process.env.TOKEN || process.env.DISCORD_TOKEN,
  clientId: process.env.CLIENT_ID,
  adminRoleId: process.env.ADMIN_ROLE_ID || null,
  prefix: process.env.PREFIX || "!",
  selfDeaf: parseBool(process.env.SELF_DEAF, true),
  selfMute: parseBool(process.env.SELF_MUTE, true),
  persistenceFile: process.env.PERSISTENCE_FILE || path.join(__dirname, "voice_state.json"),
  reconnect: {
    baseDelayMs: 3000,
    maxDelayMs: 60000,
    maxAttempts: 10,
    multiplier: 1.8,
    jitterMs: 1000,
  },
  voiceTimeoutMs: 20000,
  joinMaxAttempts: 2, // Coba join maksimal 2x
};

function parseBool(value, defaultValue) {
  if (value === undefined || value === null || value === "") return defaultValue;
  return ["true", "1", "yes", "on"].includes(String(value).toLowerCase());
}

function log(level, message) {
  const t = new Date().toISOString();
  const icons = { info: "ℹ️", warn: "⚠️", error: "❌", success: "✅", debug: "🔍" };
  console.log(`[${t}] ${icons[level] || "•"} ${message}`);
}

// ============================================================
// 3. PERSISTENCE - SIMPAN STATE ANTAR RESTART
// ============================================================
const voiceState = new Map();
const reconnectTimers = new Map();

function loadPersistence() {
  try {
    if (!fs.existsSync(CONFIG.persistenceFile)) return;
    const data = JSON.parse(fs.readFileSync(CONFIG.persistenceFile, "utf8"));
    if (Array.isArray(data)) {
      data.forEach(([gid, state]) => voiceState.set(gid, { ...state, attempts: 0 }));
      log("info", `Persistence dimuat: ${voiceState.size} server`);
    }
  } catch (err) {
    log("warn", `Gagal muat persistence: ${err.message}`);
  }
}

function savePersistence() {
  try {
    fs.writeFileSync(CONFIG.persistenceFile, JSON.stringify(Array.from(voiceState.entries()), null, 2));
  } catch (err) {
    log("warn", `Gagal simpan persistence: ${err.message}`);
  }
}

// ============================================================
// 4. FUNGSI BANTUAN
// ============================================================
function isVoiceChannel(channel) {
  return channel && (channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice);
}

function canBotJoin(channel, botMember) {
  const perms = channel.permissionsFor(botMember);
  const missing = [];
  if (!perms.has(PermissionsBitField.Flags.ViewChannel)) missing.push("ViewChannel");
  if (!perms.has(PermissionsBitField.Flags.Connect)) missing.push("Connect");
  if (!perms.has(PermissionsBitField.Flags.Speak)) missing.push("Speak");
  return { ok: missing.length === 0, missing };
}

function isChannelFull(channel) {
  return channel.userLimit > 0 && channel.members.size >= channel.userLimit;
}

function calcDelay(attempt) {
  const base = Math.min(CONFIG.reconnect.maxDelayMs, CONFIG.reconnect.baseDelayMs * Math.pow(CONFIG.reconnect.multiplier, attempt - 1));
  return Math.floor(base + Math.random() * CONFIG.reconnect.jitterMs);
}

function clearReconnectTimer(guildId) {
  const t = reconnectTimers.get(guildId);
  if (t) { clearTimeout(t); reconnectTimers.delete(guildId); }
}

function safeDestroy(connection) {
  try {
    connection.removeAllListeners();
    if (connection.state?.status !== VoiceConnectionStatus.Destroyed) {
      connection.destroy();
    }
  } catch {}
}

// ============================================================
// 5. INISIALISASI CLIENT DISCORD
// ============================================================
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
  ],
  partials: [Partials.Channel],
});

// ============================================================
// 6. VOICE RECONNECT HANDLER
// ============================================================
function attachReconnectHandler(connection, guild) {
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    log("warn", `Koneksi terputus di "${guild.name}"`);
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
      log("success", `Koneksi pulih otomatis di "${guild.name}"`);
      const s = voiceState.get(guild.id);
      if (s) s.attempts = 0;
      return;
    } catch {
      safeDestroy(connection);
    }

    const state = voiceState.get(guild.id);
    if (!state) return;

    state.attempts = (state.attempts || 0) + 1;
    if (state.attempts > CONFIG.reconnect.maxAttempts) {
      log("error", `Batas reconnect tercapai di "${guild.name}", berhenti mencoba`);
      voiceState.delete(guild.id);
      savePersistence();
      return;
    }

    const delay = calcDelay(state.attempts);
    log("info", `Reconnect #${state.attempts} dalam ${Math.round(delay/1000)} detik...`);
    clearReconnectTimer(guild.id);
    reconnectTimers.set(guild.id, setTimeout(() => doReconnect(guild, state), delay));
  });

  connection.on("error", (err) => {
    log("error", `Voice error di "${guild.name}": ${err.message}`);
  });
}

async function doReconnect(guild, state) {
  try {
    const channel = await guild.channels.fetch(state.channelId).catch(() => null);
    if (!channel || !isVoiceChannel(channel)) {
      log("warn", `Channel tidak valid di "${guild.name}", hapus state`);
      voiceState.delete(guild.id);
      savePersistence();
      return;
    }

    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!botMember) return;

    const perm = canBotJoin(channel, botMember);
    if (!perm.ok) {
      log("warn", `Kurang izin di "${channel.name}": ${perm.missing.join(", ")}`);
      return;
    }

    if (isChannelFull(channel)) {
      log("warn", `Channel "${channel.name}" penuh`);
      return;
    }

    const existing = getVoiceConnection(guild.id);
    if (existing) {
      safeDestroy(existing);
      await new Promise(r => setTimeout(r, 200));
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: CONFIG.selfDeaf,
      selfMute: CONFIG.selfMute,
    });

    await entersState(connection, VoiceConnectionStatus.Ready, 30000);
    attachReconnectHandler(connection, guild);
    state.attempts = 0;
    state.lastJoinedAt = Date.now();
    savePersistence();
    log("success", `Reconnect BERHASIL ke "${channel.name}"`);
  } catch (err) {
    log("error", `Reconnect GAGAL: ${err.message}`);
  }
}

// ============================================================
// 7. HANDLE JOIN - VERSI AMAN (ANTI ERROR)
// ============================================================
async function handleJoin(guild, voiceChannel, requester) {
  if (!sodiumReady) {
    throw new Error("libsodium belum siap. Tunggu 5-10 detik lagi, atau restart bot jika masih error.");
  }

  if (!isVoiceChannel(voiceChannel)) {
    throw new Error(`Channel "${voiceChannel.name}" bukan voice channel yang valid.`);
  }

  const botMember = guild.members.me || await guild.members.fetchMe();

  const perm = canBotJoin(voiceChannel, botMember);
  if (!perm.ok) {
    throw new Error(`Bot kurang izin: **${perm.missing.join(", ")}**. Minta admin server tambahkan izin ini.`);
  }

  if (isChannelFull(voiceChannel)) {
    throw new Error(`Channel "${voiceChannel.name}" sudah penuh (${voiceChannel.members.size}/${voiceChannel.userLimit}).`);
  }

  // Bersihkan koneksi lama
  const existing = getVoiceConnection(guild.id);
  if (existing) {
    if (existing.joinConfig.channelId === voiceChannel.id) {
      return { ok: true, alreadyThere: true, channel: voiceChannel };
    }
    safeDestroy(existing);
    await new Promise(r => setTimeout(r, 300));
  }

  clearReconnectTimer(guild.id);

  // Coba beberapa kali sebelum menyerah
  for (let attempt = 1; attempt <= CONFIG.joinMaxAttempts; attempt++) {
    log("info", `Percobaan join #${attempt}/${CONFIG.joinMaxAttempts} ke "${voiceChannel.name}"...`);

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: CONFIG.selfDeaf,
      selfMute: CONFIG.selfMute,
    });

    connection.on("stateChange", (oldS, newS) => {
      log("debug", `Voice state: ${oldS.status} → ${newS.status}`);
    });

    const startTime = Date.now();

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, CONFIG.voiceTimeoutMs);

      // ===== BERHASIL! =====
      connection.removeAllListeners("stateChange");
      attachReconnectHandler(connection, guild);

      voiceState.set(guild.id, {
        channelId: voiceChannel.id,
        attempts: 0,
        lastJoinedAt: Date.now(),
        joinedByTag: requester?.tag,
      });
      savePersistence();

      log("success", `✅ Berhasil join ke "${voiceChannel.name}" di "${guild.name}"`);
      return { ok: true, alreadyThere: false, channel: voiceChannel };

    } catch (err) {
      const elapsed = Date.now() - startTime;
      const currentStatus = connection.state?.status;
      log("warn", `Percobaan #${attempt} gagal | status: ${currentStatus} | ${err.name}`);

      safeDestroy(connection);

      // Jika percobaan terakhir, berikan pesan error yang jelas
      if (attempt === CONFIG.joinMaxAttempts) {
        // Deteksi: stuck di signalling > 15 detik = UDP DIBLOKIR
        if (currentStatus === "signalling" && elapsed > 15000) {
          throw new Error(
            "🚫 **UDP DIBLOKIR OLEH HOSTING**\n\n" +
            "Bot berhasil kontak Discord, tapi paket suara (UDP) terblokir firewall Pterodactyl.\n\n" +
            "**Cara mengatasi:** Kirim pesan ini ke admin hosting:\n" +
            "> \"Mohon dibukakan **port UDP outbound** untuk server saya. Bot Discord voice butuh koneksi UDP ke server Discord.\"\n\n" +
            "Ini masalah jaringan hosting, bukan kode bot. Setelah UDP dibuka, bot akan langsung jalan normal."
          );
        }

        if (err.name === "TimeoutError") {
          throw new Error(
            "⏱️ **Timeout koneksi.**\n" +
            "Kemungkinan besar UDP diblokir firewall. Minta admin hosting buka UDP outbound."
          );
        }

        throw new Error(`Gagal terhubung: ${err.message}. Coba lagi atau restart bot.`);
      }

      // Jeda sebelum coba lagi
      log("info", "Coba lagi dalam 2 detik...");
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

// ============================================================
// 8. HANDLE LEAVE & STATUS
// ============================================================
function handleLeave(guild, requester) {
  clearReconnectTimer(guild.id);
  const conn = getVoiceConnection(guild.id);
  if (!conn) return { ok: false };
  const ch = guild.channels.cache.get(conn.joinConfig.channelId);
  safeDestroy(conn);
  voiceState.delete(guild.id);
  savePersistence();
  log("info", `Keluar dari "${ch?.name || "VC"}" di "${guild.name}"`);
  return { ok: true, channel: ch };
}

function handleStatus(guild) {
  const conn = getVoiceConnection(guild.id);
  const state = voiceState.get(guild.id);
  if (!conn && !state) return { connected: false };
  const channel = conn ? guild.channels.cache.get(conn.joinConfig.channelId) : null;
  return {
    connected: !!conn,
    status: conn?.state?.status || "disconnected",
    channel,
    attempts: state?.attempts || 0,
    lastJoinedAt: state?.lastJoinedAt,
    joinedBy: state?.joinedByTag,
  };
}

// ============================================================
// 9. SISTEM PERMISSION COMMAND
// ============================================================
function canUseCommand(member) {
  if (CONFIG.adminRoleId) {
    return member.permissions.has(PermissionsBitField.Flags.Administrator) || member.roles.cache.has(CONFIG.adminRoleId);
  }
  return true;
}

// ============================================================
// 10. DAFTAR SLASH COMMANDS
// ============================================================
const slashCommands = [
  new SlashCommandBuilder().setName("joinvc").setDescription("Bot masuk ke voice channel kamu"),
  new SlashCommandBuilder().setName("leavevc").setDescription("Bot keluar dari voice channel"),
  new SlashCommandBuilder().setName("status").setDescription("Cek status bot"),
].map(c => c.toJSON());

async function registerSlash() {
  if (!CONFIG.clientId) {
    log("warn", "CLIENT_ID tidak ada di .env → slash command dilewati (command ! tetap jalan)");
    return;
  }
  try {
    const rest = new REST({ version: "10" }).setToken(CONFIG.token);
    await rest.put(Routes.applicationCommands(CONFIG.clientId), { body: slashCommands });
    log("success", "Slash commands terdaftar");
  } catch (err) {
    log("error", `Gagal daftar slash: ${err.message}`);
  }
}

// ============================================================
// 11. AUTO-JOIN SETELAH BOT RESTART
// ============================================================
async function autoJoinPersistence() {
  if (voiceState.size === 0) return;
  log("info", `Auto-join ke ${voiceState.size} channel dari persistence...`);
  for (const [guildId, state] of voiceState.entries()) {
    try {
      const guild = await client.guilds.fetch(guildId).catch(() => null);
      if (!guild) { voiceState.delete(guildId); continue; }
      const channel = await guild.channels.fetch(state.channelId).catch(() => null);
      if (!channel || !isVoiceChannel(channel)) { voiceState.delete(guildId); continue; }
      await new Promise(r => setTimeout(r, 500));
      await handleJoin(guild, channel, { tag: "auto-restore" });
    } catch (err) {
      log("warn", `Auto-join gagal guild ${guildId}: ${err.message.split("\n")[0]}`);
    }
  }
  savePersistence();
}

// ============================================================
// 12. EVENT HANDLERS
// ============================================================
client.once("ready", async () => {
  log("success", `Bot login sebagai ${client.user.tag}`);
  log("info", `Aktif di ${client.guilds.cache.size} server`);
  await registerSlash();
  await autoJoinPersistence();
  setInterval(savePersistence, 30000);
  try { client.user.setActivity("Voice AFK Mode", { type: 2 }); } catch {}
  log("success", "🚀 Bot SIAP! Gunakan /joinvc atau !joinvc");
});

client.on("voiceStateUpdate", async (oldState, newState) => {
  if (newState.member?.id !== client.user.id) return;
  const guild = newState.guild;
  if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
    const state = voiceState.get(guild.id);
    if (state && state.channelId !== newState.channelId) {
      log("info", `Bot dipindahkan ke channel baru di "${guild.name}"`);
      state.channelId = newState.channelId;
      state.attempts = 0;
      savePersistence();
      const conn = getVoiceConnection(guild.id);
      if (conn) {
        conn.removeAllListeners(VoiceConnectionStatus.Disconnected);
        conn.removeAllListeners("error");
        attachReconnectHandler(conn, guild);
      }
    }
  }
});

client.on("guildDelete", (guild) => {
  log("warn", `Bot dihapus dari server "${guild.name}"`);
  voiceState.delete(guild.id);
  clearReconnectTimer(guild.id);
  savePersistence();
});

// ============================================================
// 13. HANDLER PREFIX COMMAND (!)
// ============================================================
client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(CONFIG.prefix)) return;
  const args = message.content.slice(CONFIG.prefix.length).trim().split(/\s+/);
  const cmd = args.shift().toLowerCase();
  if (!["joinvc", "leavevc", "status"].includes(cmd)) return;
  if (!canUseCommand(message.member)) return message.reply("❌ Kamu tidak punya izin.").catch(()=>{});

  if (cmd === "joinvc") {
    const vc = message.member?.voice?.channel;
    if (!vc) return message.reply("⚠️ Masuk voice channel dulu!");
    try {
      const r = await handleJoin(message.guild, vc, message.author);
      message.reply(r.alreadyThere ? `ℹ️ Bot sudah ada di **${r.channel.name}**` : `✅ Bot masuk ke **${r.channel.name}** (AFK mode)`);
    } catch (err) {
      log("error", `!joinvc gagal: ${err.message.split("\n")[0]}`);
      message.reply(`❌ ${err.message}`).catch(()=>{});
    }
  }
  if (cmd === "leavevc") {
    const r = handleLeave(message.guild, message.author);
    message.reply(r.ok ? `👋 Bot keluar dari **${r.channel?.name || "VC"}**` : "ℹ️ Bot tidak ada di VC manapun");
  }
  if (cmd === "status") {
    const s = handleStatus(message.guild);
    if (!s.connected) return message.reply("ℹ️ Bot tidak terhubung ke VC manapun");
    const lines = [`📡 **Status Bot**`, ``, `• Channel: **${s.channel?.name || "?"}**`, `• Status: \`${s.status}\``, `• Reconnect attempts: ${s.attempts}`];
    if (s.joinedBy) lines.push(`• Di-join oleh: ${s.joinedBy}`);
    if (s.lastJoinedAt) lines.push(`• Terakhir join: <t:${Math.floor(s.lastJoinedAt/1000)}:R>`);
    message.reply(lines.join("\n"));
  }
});

// ============================================================
// 14. HANDLER SLASH COMMAND (/)
// ============================================================
client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand() || !interaction.guild) return;
  if (!canUseCommand(interaction.member)) return interaction.reply({ content: "❌ Kamu tidak punya izin.", ephemeral: true });

  if (interaction.commandName === "joinvc") {
    await interaction.deferReply().catch(()=>{});
    const vc = interaction.member?.voice?.channel;
    if (!vc) return interaction.editReply("⚠️ Masuk voice channel dulu!");
    try {
      const r = await handleJoin(interaction.guild, vc, interaction.user);
      interaction.editReply(r.alreadyThere ? `ℹ️ Bot sudah ada di **${r.channel.name}**` : `✅ Bot masuk ke **${r.channel.name}** (AFK mode)`);
    } catch (err) {
      log("error", `/joinvc gagal: ${err.message.split("\n")[0]}`);
      interaction.editReply(`❌ ${err.message}`).catch(()=>{});
    }
  }
  if (interaction.commandName === "leavevc") {
    const r = handleLeave(interaction.guild, interaction.user);
    interaction.reply(r.ok ? `👋 Bot keluar dari **${r.channel?.name || "VC"}**` : "ℹ️ Bot tidak ada di VC manapun");
  }
  if (interaction.commandName === "status") {
    const s = handleStatus(interaction.guild);
    if (!s.connected) return interaction.reply("ℹ️ Bot tidak terhubung ke VC manapun");
    const lines = [`📡 **Status Bot**`, ``, `• Channel: **${s.channel?.name || "?"}**`, `• Status: \`${s.status}\``, `• Reconnect attempts: ${s.attempts}`];
    if (s.joinedBy) lines.push(`• Di-join oleh: ${s.joinedBy}`);
    if (s.lastJoinedAt) lines.push(`• Terakhir join: <t:${Math.floor(s.lastJoinedAt/1000)}:R>`);
    interaction.reply(lines.join("\n"));
  }
});

// ============================================================
// 15. GLOBAL ERROR HANDLER (BOT TIDAK GAMPANG CRASH)
// ============================================================
process.on("unhandledRejection", (err) => {
  log("error", `UNHANDLED: ${err?.message || err}`);
});

process.on("uncaughtException", (err) => {
  log("error", `FATAL: ${err.message}`);
  try { savePersistence(); } catch {}
  setTimeout(() => process.exit(1), 1000);
});

process.on("SIGINT", () => {
  log("info", "Menerima sinyal SIGINT, simpan state & keluar...");
  try { savePersistence(); } catch {}
  client.destroy();
  process.exit(0);
});

process.on("SIGTERM", () => {
  log("info", "Menerima sinyal SIGTERM, simpan state & keluar...");
  try { savePersistence(); } catch {}
  client.destroy();
  process.exit(0);
});

// ============================================================
// 16. START BOT!
// ============================================================
if (!CONFIG.token) {
  console.error("❌ TOKEN tidak ditemukan! Buat file .env dengan baris: TOKEN=token_bot_kamu");
  process.exit(1);
} else {
  loadPersistence();
  log("info", "Login ke Discord...");
  client.login(CONFIG.token).catch((err) => {
    log("error", `Gagal login: ${err.message}`);
    if (err.code === "TokenInvalid") log("error", "Token salah! Ambil token baru di Discord Developer Portal.");
    process.exit(1);
  });
}
