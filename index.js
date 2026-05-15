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
    TextInputStyle
} = require('discord.js');

const { Manager } = require('magmastream');

const express = require('express');
const path = require('path');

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
// TOKEN
// ==========================
const TOKEN = process.env.TOKEN;

if (!TOKEN) {
    console.log('❌ TOKEN NÃO ENCONTRADA');
    process.exit(1);
}

// ==========================
// CLIENT
// ==========================
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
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

            secure: process.env.LAVALINK_SECURE === 'true',

            retryAmount: 999999,

            retryDelay: 10000
        }
    ],

    defaultSearchPlatform: 'ytmsearch',

    send(id, payload) {

        const guild =
            client.guilds.cache.get(id);

        if (guild) {

            guild.shard.send(payload);
        }
    }
});

// ==========================
// WEB SERVER
// ==========================
const app = express();

const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {

    const node =
        [...manager.nodes.values()][0];

    res.json({
        status:
            client?.isReady()
                ? 'ONLINE'
                : 'OFFLINE',

        ram:
            `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,

        calls:
            manager.players.size,

        pingLavalink:
            node
                ? `${node.ping || 0}ms`
                : 'Offline',

        comandos:
            commands.length,

        erros: 0
    });
});

app.listen(PORT, () => {
    console.log(`🌐 Painel iniciado na porta ${PORT}`);
});

// ==========================
// AUTO PING LAVALINK
// ==========================
setInterval(() => {

    const protocolo =
        process.env.LAVALINK_SECURE === 'true'
            ? 'https'
            : 'http';

    const porta =
        process.env.LAVALINK_PORT;

    const host =
        process.env.LAVALINK_HOST;

    const lavalinkUrl =
        `${protocolo}://${host}:${porta}/v4/info`;

    fetch(lavalinkUrl, {
        headers: {
            Authorization:
                process.env.LAVALINK_PASSWORD
        }
    })

        .then(res => {

            if (res.ok) {

                console.log(
                    '🟢 [AUTO-PING] Lavalink acordado!'
                );
            }
        })

        .catch(err => {

            console.log(
                '🔴 [AUTO-PING] Erro:',
                err.message
            );
        });

}, 5 * 60 * 1000);

// ==========================
// EVENTOS LAVALINK
// ==========================
manager.on('nodeConnect', node => {

    console.log(
        `✅ Lavalink conectado: ${node.options.host}`
    );
});

manager.on('nodeReady', node => {

    console.log(
        `🚀 Lavalink pronto: ${node.options.host}`
    );
});

manager.on('nodeReconnect', node => {

    console.log(
        `🔄 Reconectando Lavalink: ${node.options.host}`
    );
});

manager.on('nodeDisconnect', (node, event) => {

    console.log(
        `⚠️ Lavalink desconectado: ${event.code}`
    );
});

manager.on('nodeClosed', node => {

    console.log(
        `🚪 Lavalink fechado: ${node.options.host}`
    );
});

manager.on('nodeError', (node, error) => {

    console.log(
        `❌ Erro Lavalink:`,
        error.message
    );
});

manager.on('debug', msg => {

    console.log('[DEBUG]', msg);
});

// ==========================
// TRACK START
// ==========================
manager.on('trackStart', player => {

    const timeout =
        leaveTimeouts.get(player.guildId);

    if (timeout) {

        clearTimeout(timeout);

        leaveTimeouts.delete(player.guildId);

        console.log(
            `⏱️ Timer cancelado ${player.guildId}`
        );
    }
});

// ==========================
// QUEUE END
// ==========================
manager.on('queueEnd', player => {

    console.log(
        `⏳ Fila acabou ${player.guildId}`
    );

    const timeout = setTimeout(() => {

        const currentPlayer =
            manager.players.get(player.guildId);

        if (currentPlayer) {

            currentPlayer.destroy();

            console.log(
                `👋 Saí da call ${player.guildId}`
            );
        }

        leaveTimeouts.delete(player.guildId);

    }, 3 * 60 * 1000);

    leaveTimeouts.set(player.guildId, timeout);
});

// ==========================
// COMMANDS
// ==========================
const commands = [
    {
        name: 'entrar',
        description: 'Entrar na call'
    },

    {
        name: 'sair',
        description: 'Sair da call'
    },

    {
        name: 'pular',
        description: 'Pular música'
    },

    {
        name: 'tocar',
        description: 'Tocar música',
        options: [
            {
                name: 'nome',
                description: 'Nome da música',
                type: 3,
                required: true
            }
        ]
    },

    {
        name: 'criarconta',
        description: 'Criar conta'
    },

    {
        name: 'logar',
        description: 'Fazer login'
    },

    {
        name: 'logout',
        description: 'Sair da conta'
    },

    {
        name: 'criarplaylist',
        description: 'Salvar playlist',

        options: [
            {
                name: 'm1',
                description: 'Música 1',
                type: 3,
                required: true
            },

            {
                name: 'm2',
                description: 'Música 2',
                type: 3,
                required: false
            },

            {
                name: 'm3',
                description: 'Música 3',
                type: 3,
                required: false
            }
        ]
    },

    {
        name: 'reproplaylist',
        description: 'Reproduzir playlist salva'
    }
];

// ==========================
// SAFE REPLY
// ==========================
async function safeReply(interaction, data) {

    try {

        if (interaction.deferred) {
            return await interaction.editReply(data);
        }

        if (interaction.replied) {
            return await interaction.followUp(data);
        }

        return await interaction.reply(data);

    } catch (err) {

        console.log(
            'SAFE REPLY ERROR:',
            err
        );
    }
}

// ==========================
// LOGIN CHECK
// ==========================
async function checkLogin(uid) {

    const d =
        await getDoc(doc(db, 'sessoes', uid));

    return d.exists();
}

// ==========================
// READY
// ==========================
client.once('ready', async () => {

    console.log(`✅ ${client.user.tag}`);

    try {

        await manager.init(client.user.id);

        console.log(
            '✅ Magmastream iniciado!'
        );

    } catch (err) {

        console.log(
            '❌ Erro ao iniciar Magmastream:',
            err
        );
    }

    try {

        const rest =
            new REST({ version: '10' })
                .setToken(TOKEN);

        await rest.put(
            Routes.applicationCommands(
                client.user.id
            ),
            { body: commands }
        );

        console.log(
            '✅ Comandos registrados'
        );

    } catch (err) {

        console.log(
            'REGISTER ERROR:',
            err
        );
    }
});

// ==========================
// RAW
// ==========================
client.on(
    'raw',
    d => manager.updateVoiceState(d)
);

// ==========================
// INTERACTIONS
// ==========================
client.on(
    'interactionCreate',
    async interaction => {

        if (
            interaction.isChatInputCommand()
        ) {

            const command =
                interaction.commandName;

            const guildId =
                interaction.guild.id;

            const userId =
                interaction.user.id;

            // ==================
            // ENTRAR
            // ==================
            if (command === 'entrar') {

                const vc =
                    interaction.member.voice.channel;

                if (!vc) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Entre em uma call!',
                            ephemeral: true
                        }
                    );
                }

                const node =
                    [...manager.nodes.values()]
                        .find(
                            n => n.connected
                        );

                if (!node) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Lavalink offline no momento.',
                            ephemeral: true
                        }
                    );
                }

                try {

                    const player =
                        manager.create({
                            guildId:
                                interaction.guild.id,

                            voiceId:
                                vc.id,

                            textId:
                                interaction.channel.id,

                            selfDeafen: true
                        });

                    player.connect();

                    return safeReply(
                        interaction,
                        {
                            content:
                                '🎤 Entrei na call!'
                        }
                    );

                } catch (err) {

                    console.log(
                        'PLAYER ERROR:',
                        err
                    );

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Erro ao conectar no Lavalink.',
                            ephemeral: true
                        }
                    );
                }
            }

            // ==================
            // SAIR
            // ==================
            if (command === 'sair') {

                const player =
                    manager.players.get(guildId);

                if (player) {
                    player.destroy();
                }

                return safeReply(
                    interaction,
                    {
                        content:
                            '👋 Saí da call!'
                    }
                );
            }

            // ==================
            // PULAR
            // ==================
            if (command === 'pular') {

                const player =
                    manager.players.get(guildId);

                if (!player) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Nada tocando!',
                            ephemeral: true
                        }
                    );
                }

                player.stop();

                return safeReply(
                    interaction,
                    {
                        content:
                            '⏭️ Música pulada!'
                    }
                );
            }

            // ==================
            // TOCAR
            // ==================
            if (command === 'tocar') {

                const query =
                    interaction.options.getString('nome');

                await interaction.deferReply();

                try {

                    const player =
                        manager.players.get(guildId);

                    if (!player) {

                        return interaction.editReply(
                            '❌ Use /entrar primeiro!'
                        );
                    }

                    const res =
                        await manager.search(
                            query,
                            interaction.user
                        );

                    if (
                        !res.tracks.length
                    ) {

                        return interaction.editReply(
                            '❌ Música não encontrada.'
                        );
                    }

                    const track =
                        res.tracks[0];

                    player.queue.add(track);

                    await interaction.editReply(
                        `✅ Música adicionada: ${track.title}`
                    );

                    if (
                        !player.playing &&
                        !player.paused
                    ) {

                        try {

                            player.play();

                        } catch (e) {

                            console.log(
                                'PLAY ERROR:',
                                e
                            );
                        }
                    }

                } catch (err) {

                    console.log(
                        'TOCAR ERROR:',
                        err
                    );

                    return interaction.editReply(
                        '❌ Erro ao tocar.'
                    );
                }
            }
        }
    }
);

// ==========================
// ANTI CRASH
// ==========================
process.on(
    'unhandledRejection',
    err => {
        console.log(
            'UNHANDLED:',
            err
        );
    }
);

process.on(
    'uncaughtException',
    err => {
        console.log(
            'UNCAUGHT:',
            err
        );
    }
);

client.on('error', err => {
    console.log(
        'CLIENT ERROR:',
        err
    );
});

// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
