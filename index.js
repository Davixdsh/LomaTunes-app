require('dotenv').config();

// ==========================
// IMPORTS
// ==========================
const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    ActionRowBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
    ButtonBuilder,
    ButtonStyle
} = require('discord.js');

const { Manager } = require('magmastream');

const express = require('express');
const path = require('path');

// ==========================
// WEB SERVER
// ==========================
const app = express();

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
    res.send('BOT ONLINE');
});

app.listen(PORT, () => {
    console.log(`🌐 Painel iniciado na porta ${PORT}`);
});

// ==========================
// FIREBASE
// ==========================
const { initializeApp } = require('firebase/app');

const {
    getFirestore,
    doc,
    setDoc,
    deleteDoc,
    getDoc
} = require('firebase/firestore');

const {
    getAuth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword
} = require('firebase/auth');

// ==========================
// FIREBASE CONFIG
// ==========================
const firebaseApp = initializeApp({
    apiKey: process.env.FIREBASE_API_KEY,
    authDomain: process.env.FIREBASE_AUTH_DOMAIN,
    projectId: process.env.FIREBASE_PROJECT_ID,
    storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.FIREBASE_APP_ID
});

const db = getFirestore(firebaseApp);
const auth = getAuth(firebaseApp);

// ==========================
// TOKEN E CLIENT
// ==========================
const TOKEN = process.env.TOKEN;

if (!TOKEN) {
    console.log('❌ TOKEN NÃO ENCONTRADA');
    process.exit(1);
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMembers  // ✅ FIX #1: adicionado para cache de membros em voz
    ]
});

// ==========================
// LAVALINK (MAGMASTREAM)
// ==========================
const leaveTimeouts = new Map();

const manager = new Manager({
    nodes: [
        {
            identifier: 'main',
            host: process.env.LAVALINK_HOST,
            port: Number(process.env.LAVALINK_PORT),
            password: process.env.LAVALINK_PASSWORD,
            secure: process.env.LAVALINK_SECURE === 'true', // ✅ FIX #2: 'secure' em vez de 'useSSL' (API correta do magmastream)
            retryAmount: 999999,                            // ✅ FIX #3: 'retryAmount' em vez de 'maxRetryAttempts'
            retryDelay: 10000                               // ✅ FIX #4: 'retryDelay' em vez de 'retryDelayMs'
        }
    ],

    defaultSearchPlatform: 'ytsearch',
    autoPlay: true, // ✅ FIX #5: 'autoPlay' substitui o depreciado 'playNextOnEnd'

    send(id, payload) {
        const guild = client.guilds.cache.get(id);
        if (guild?.shard) {
            guild.shard.send(payload);
        }
    }
});

// ==========================
// RAW — ✅ FIX #6: filtra apenas os pacotes de voz necessários
// ==========================
client.on('raw', d => {
    if (['VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE'].includes(d.t)) {
        manager.updateVoiceState(d);
    }
});

// ==========================
// EVENTOS LAVALINK
// ==========================
manager.on('nodeConnect', node => console.log(`✅ Lavalink conectado: ${node.options.host}`));
manager.on('nodeReady', node => console.log(`🚀 Lavalink pronto: ${node.options.host}`));
manager.on('nodeReconnect', node => console.log(`🔄 Reconectando Lavalink: ${node.options.host}`));
manager.on('nodeDisconnect', (node, event) => console.log(`⚠️ Lavalink desconectado: ${event?.code}`));
manager.on('nodeClosed', node => console.log(`🚪 Lavalink fechado: ${node.options.host}`));
manager.on('nodeError', (node, error) => console.log(`❌ Erro Lavalink:`, error.message));

// ==========================
// TRACK START E QUEUE END
// ==========================
manager.on('trackStart', (player) => {
    const timeout = leaveTimeouts.get(player.guildId);
    if (timeout) {
        clearTimeout(timeout);
        leaveTimeouts.delete(player.guildId);
        console.log(`⏱️ Timer cancelado ${player.guildId}`);
    }
});

manager.on('queueEnd', player => {
    console.log(`⏳ Fila acabou ${player.guildId}`);
    const timeout = setTimeout(() => {
        const currentPlayer = manager.players.get(player.guildId);
        if (currentPlayer) {
            currentPlayer.destroy();
            console.log(`👋 Saí da call ${player.guildId}`);
        }
        leaveTimeouts.delete(player.guildId);
    }, 3 * 60 * 1000);
    leaveTimeouts.set(player.guildId, timeout);
});

// ==========================
// FUNÇÕES AUXILIARES
// ==========================
async function checkLogin(userId) {
    try {
        const docRef = doc(db, 'sessoes', userId);
        const docSnap = await getDoc(docRef);
        return docSnap.exists();
    } catch (err) {
        console.error('Erro ao verificar login:', err);
        return false;
    }
}

async function safeReply(interaction, data) {
    try {
        if (interaction.deferred) return await interaction.editReply(data);
        if (interaction.replied) return await interaction.followUp(data);
        return await interaction.reply(data);
    } catch (err) {
        console.log('SAFE REPLY ERROR:', err);
    }
}

// ==========================
// COMMANDS
// ==========================
const commands = [
    { name: 'entrar', description: 'Entrar na call' },
    { name: 'sair', description: 'Sair da call' },
    { name: 'pular', description: 'Pular música' },
    {
        name: 'tocar',
        description: 'Tocar música',
        options: [{ name: 'nome', description: 'Nome da música', type: 3, required: true }]
    },
    { name: 'criarconta', description: 'Criar conta' },
    { name: 'logar', description: 'Fazer login' },
    { name: 'logout', description: 'Sair da conta' },
    {
        name: 'criarplaylist',
        description: 'Salvar playlist',
        options: [
            { name: 'm1', description: 'Música 1', type: 3, required: true },
            { name: 'm2', description: 'Música 2', type: 3, required: false },
            { name: 'm3', description: 'Música 3', type: 3, required: false }
        ]
    },
    { name: 'reproplaylist', description: 'Reproduzir playlist salva' }
];

// ==========================
// READY — ✅ FIX #7: manager.init() direto, sem setTimeout
// ==========================
client.once('ready', async () => {
    console.log(`✅ ${client.user.tag}`);

    try {
        await manager.init(client.user.id); // ✅ sem delay fixo
        console.log('✅ Magmastream iniciado!');
    } catch (err) {
        console.log('❌ Erro ao iniciar Magmastream:', err);
    }

    try {
        const rest = new REST({ version: '10' }).setToken(TOKEN);
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('✅ Comandos registrados');
    } catch (err) {
        console.log('REGISTER ERROR:', err);
    }
});

// ==========================
// INTERACTIONS
// ==========================
client.on('interactionCreate', async interaction => {

    const userId = interaction.user.id;
    const guildId = interaction.guild?.id;

    // ==================
    // MODAIS
    // ==================
    if (interaction.isModalSubmit()) {
        const email = interaction.fields.getTextInputValue('email');
        const senha = interaction.fields.getTextInputValue('senha');

        if (interaction.customId === 'modal_criar') {
            try {
                await createUserWithEmailAndPassword(auth, email, senha);
                return safeReply(interaction, {
                    content: '✅ Conta criada com sucesso! Use /logar para entrar.',
                    flags: MessageFlags.Ephemeral
                });
            } catch (err) {
                return safeReply(interaction, {
                    content: `❌ Erro ao criar conta: ${err.message}`,
                    flags: MessageFlags.Ephemeral
                });
            }
        }

        if (interaction.customId === 'modal_login') {
            try {
                await signInWithEmailAndPassword(auth, email, senha);
                await setDoc(doc(db, 'sessoes', userId), { loggedIn: true });
                return safeReply(interaction, {
                    content: '✅ Login efetuado com sucesso!',
                    flags: MessageFlags.Ephemeral
                });
            } catch (err) {
                return safeReply(interaction, {
                    content: `❌ Erro no login: ${err.message}`,
                    flags: MessageFlags.Ephemeral
                });
            }
        }
        return;
    }

    // ==================
    // BOTÕES DO PLAYER
    // ==================
    if (interaction.isButton()) {
        const player = manager.players.get(guildId);

        if (!player) {
            return safeReply(interaction, {
                content: '❌ Nenhuma música tocando agora.',
                flags: MessageFlags.Ephemeral
            });
        }

        const id = interaction.customId;
        await interaction.deferUpdate();

        if (id === 'pause_resume') {
            player.pause(!player.paused);
            return interaction.followUp({
                content: player.paused ? '⏸️ Música pausada.' : '▶️ Música retomada.',
                flags: MessageFlags.Ephemeral
            });
        }

        if (id === 'skip') {
            player.stop();
            return interaction.followUp({ content: '⏭️ Música pulada.', flags: MessageFlags.Ephemeral });
        }

        if (id === 'previous') {
            // ✅ FIX #8: verificação segura de música anterior
            const prev = player.queue.previous;
            if (prev) {
                player.queue.unshift(prev);
                player.stop();
                return interaction.followUp({ content: '⏮️ Tocando a anterior.', flags: MessageFlags.Ephemeral });
            } else {
                player.seek(0);
                return interaction.followUp({ content: '⏮️ Música reiniciada.', flags: MessageFlags.Ephemeral });
            }
        }

        if (id === 'backward') {
            const newPosition = Math.max(0, player.position - 10000);
            player.seek(newPosition);
            return interaction.followUp({ content: '⏪ Voltou 10 segundos.', flags: MessageFlags.Ephemeral });
        }

        if (id === 'forward') {
            // ✅ FIX #9: usa apenas .duration (propriedade correta do magmastream)
            const duration = player.queue.current?.duration ?? 0;
            const newPosition = Math.min(duration, player.position + 10000);
            player.seek(newPosition);
            return interaction.followUp({ content: '⏩ Avançou 10 segundos.', flags: MessageFlags.Ephemeral });
        }

        return;
    }

    if (!interaction.isChatInputCommand()) return;

    const command = interaction.commandName;

    // ==================
    // ENTRAR
    // ==================
    if (command === 'entrar') {
        const vc = interaction.member.voice.channel;
        if (!vc) {
            return safeReply(interaction, {
                content: '❌ Entre em uma call!',
                flags: MessageFlags.Ephemeral
            });
        }

        try {
            const existing = manager.players.get(interaction.guild.id);
            if (existing) {
                return safeReply(interaction, {
                    content: '⚠️ Já estou em uma call!',
                    flags: MessageFlags.Ephemeral
                });
            }

            const player = manager.create({
                guildId: interaction.guild.id,
                voiceChannelId: vc.id,
                textChannelId: interaction.channel.id,
                selfDeafen: true
            });

            player.connect();
            return safeReply(interaction, { content: '🎤 Entrei na call!' });
        } catch (error) {
            console.log('PLAYER ERROR:', error);
            return safeReply(interaction, {
                content: '❌ Ocorreu um erro ao entrar na call.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    // ==================
    // TOCAR
    // ==================
    if (command === 'tocar') {
        const query = interaction.options.getString('nome');
        await interaction.deferReply();

        try {
            const player = manager.players.get(guildId);
            if (!player) {
                return interaction.editReply('❌ Use /entrar primeiro!');
            }

            const res = await manager.search(query, interaction.user);

            if (!res?.tracks?.length) {
                return interaction.editReply('❌ Música não encontrada.');
            }

            const track = res.tracks[0];
            player.queue.add(track);

            if (!player.playing && !player.paused) {
                player.play();
            }

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('previous').setEmoji('⏮️').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('backward').setEmoji('⏪').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('pause_resume').setEmoji('⏯️').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId('forward').setEmoji('⏩').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('skip').setEmoji('⏭️').setStyle(ButtonStyle.Danger)
            );

            return interaction.editReply({
                content: `🎵 Adicionado à fila:\n**${track.title}**`,
                components: [row]
            });
        } catch (err) {
            console.log('TOCAR ERROR:', err);
            return interaction.editReply('❌ Erro ao tocar.');
        }
    }

    // ==================
    // SAIR
    // ==================
    if (command === 'sair') {
        const player = manager.players.get(guildId);
        if (player) {
            player.destroy();
        }
        return safeReply(interaction, { content: '👋 Saí da call!' });
    }

    // ==================
    // PULAR
    // ==================
    if (command === 'pular') {
        const player = manager.players.get(guildId);
        if (!player) {
            return safeReply(interaction, { content: '❌ Nada tocando!', flags: MessageFlags.Ephemeral });
        }
        player.stop();
        return safeReply(interaction, { content: '⏭️ Música pulada!' });
    }

    // ==================
    // CRIAR CONTA
    // ==================
    if (command === 'criarconta') {
        const modal = new ModalBuilder().setCustomId('modal_criar').setTitle('Criar Conta');
        modal.addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('email').setLabel('Email').setStyle(TextInputStyle.Short).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true)
            )
        );
        return interaction.showModal(modal);
    }

    // ==================
    // LOGAR
    // ==================
    if (command === 'logar') {
        const modal = new ModalBuilder().setCustomId('modal_login').setTitle('Login');
        modal.addComponents(
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('email').setLabel('Email').setStyle(TextInputStyle.Short).setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
                new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true)
            )
        );
        return interaction.showModal(modal);
    }

    // ==================
    // LOGOUT
    // ==================
    if (command === 'logout') {
        await deleteDoc(doc(db, 'sessoes', userId));
        return safeReply(interaction, { content: '✅ Logout realizado!', flags: MessageFlags.Ephemeral });
    }

    // ==================
    // CRIAR PLAYLIST
    // ==================
    if (command === 'criarplaylist') {
        if (!(await checkLogin(userId))) {
            return safeReply(interaction, { content: '❌ Faça login primeiro!', flags: MessageFlags.Ephemeral });
        }

        const musics = [
            interaction.options.getString('m1'),
            interaction.options.getString('m2'),
            interaction.options.getString('m3')
        ].filter(Boolean);

        await setDoc(doc(db, 'playlists', userId), { musicas: musics });
        return safeReply(interaction, { content: '✅ Playlist salva!', flags: MessageFlags.Ephemeral });
    }

    // ==================
    // REPRO PLAYLIST
    // ==================
    if (command === 'reproplaylist') {
        if (!(await checkLogin(userId))) {
            return safeReply(interaction, { content: '❌ Faça login primeiro!', flags: MessageFlags.Ephemeral });
        }

        const playlistDoc = await getDoc(doc(db, 'playlists', userId));

        if (!playlistDoc.exists()) {
            return safeReply(interaction, { content: '❌ Playlist vazia!', flags: MessageFlags.Ephemeral });
        }

        const player = manager.players.get(guildId);
        if (!player) {
            return safeReply(interaction, { content: '❌ Use /entrar primeiro!', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply();

        const musics = playlistDoc.data().musicas || [];

        for (const music of musics) {
            const res = await manager.search(music, interaction.user);
            if (res?.tracks?.length) {
                player.queue.add(res.tracks[0]);
            }
        }

        if (!player.playing && !player.paused) {
            player.play();
        }

        return safeReply(interaction, { content: '▶️ Playlist iniciada!' });
    }
});

// ==========================
// ANTI CRASH
// ==========================
process.on('unhandledRejection', err => console.log('UNHANDLED:', err));
process.on('uncaughtException', err => console.log('UNCAUGHT:', err));
client.on('error', err => console.log('CLIENT ERROR:', err));

// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
