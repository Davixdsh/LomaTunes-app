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
const http = require('http');

// ==========================
// FIREBASE
// ==========================
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDoc } = require('firebase/firestore');
const { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword } = require('firebase/auth');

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
// WEB SERVER & AUTO-PING (Para manter tudo online)
// ==========================
const express = require('express');
const path = require('path');

const app = express();

const PORT = process.env.PORT || 3000;

// libera a pasta public
app.use(express.static(path.join(__dirname, 'public')));

// rota da API do painel
app.get('/api/status', (req, res) => {
    res.json({
        status: client?.isReady() ? 'ONLINE' : 'OFFLINE',
        ram: `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB`,
        calls: manager.players.size,
        pingLavalink: manager.nodes.first()
            ? `${manager.nodes.first().ping || 0}ms`
            : 'Offline',
        comandos: commands.length,
        erros: 0
    });
});

app.listen(PORT, () => {
    console.log(`🌐 Painel iniciado na porta ${PORT}`);
});
// Faz o bot pingar o Lavalink a cada 5 minutos enviando a senha!
setInterval(() => {
    // Montamos o link (Garante que se for seguro, usa https)
    const protocolo = process.env.LAVALINK_SECURE === 'true' ? 'https' : 'http';
    const porta = process.env.LAVALINK_PORT;
    const host = process.env.LAVALINK_HOST;
    
    const lavalinkUrl = `${protocolo}://${host}:${porta}/v4/info`;

    fetch(lavalinkUrl, {
        headers: {
            'Authorization': process.env.LAVALINK_PASSWORD
        }
    }).then(res => {
        if (res.ok) console.log('🟢 [AUTO-PING] Lavalink mantido acordado!');
    }).catch(err => {
        console.log('🔴 [AUTO-PING] Erro ao pingar Lavalink:', err.message);
    });

}, 5 * 60 * 1000); // 5 minutos em milissegundos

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

// Criamos um mapa (Map) para guardar os cronômetros de cada servidor
const leaveTimeouts = new Map();

const manager = new Manager({
    nodes: [
        {
            host: process.env.LAVALINK_HOST,
            port: Number(process.env.LAVALINK_PORT),
            password: process.env.LAVALINK_PASSWORD,
            secure: process.env.LAVALINK_SECURE === 'true',
            // Adicionado para corrigir o erro "No available nodes":
            retryAmount: 100, // Tenta conectar 100 vezes (dá tempo do Lavalink ligar)
            retryDelay: 10000 // Espera 10 segundos entre cada tentativa
        }
    ],
    defaultSearchPlatform: 'ytmsearch',
    playNextOnEnd: true, 

    send(id, payload) {
        const guild = client.guilds.cache.get(id);
        if (guild) {
            guild.shard.send(payload);
        }
    }
});

// Mensagens para os logs
manager.on('nodeConnect', node => {
    console.log(`✅ Lavalink CONECTADO COM SUCESSO via WebSocket! (${node.options.host})`);
});

manager.on('nodeError', (node, error) => {
    console.log(`❌ Erro no Lavalink (${node.options.host}):`, error.message);
});

// EVENTOS NOVOS PARA MONITORAMENTO DE QUEDAS:
manager.on('nodeDisconnect', (node, event) => {
    console.log(`⚠️ Lavalink desconectado! Código: ${event.code}, Motivo: ${event.reason}`);
});

manager.on('nodeReconnect', node => {
    console.log(`🔄 Lavalink tentando reconectar ao WebSocket...`);
});

manager.on('nodeClosed', node => {
    console.log(`🚪 Conexão com o Lavalink foi fechada.`);
});
// Evento: Quando uma música começa a tocar
manager.on('trackStart', (player, track) => {
    // Se havia um cronômetro para o bot sair desse servidor, nós cancelamos ele!
    const timeout = leaveTimeouts.get(player.guildId);
    if (timeout) {
        clearTimeout(timeout);
        leaveTimeouts.delete(player.guildId);
        console.log(`⏱️ Cronômetro cancelado no servidor ${player.guildId}. Nova música tocando!`);
    }
});

// Evento: Quando a fila de músicas termina
manager.on('queueEnd', player => {
    console.log(`⏳ Fila acabou no servidor ${player.guildId}. O bot sairá em 3 minutos se nada tocar...`);
    
    // Inicia o cronômetro de 3 minutos (3 * 60 * 1000 milissegundos)
    const timeout = setTimeout(() => {
        // Verifica se o player ainda existe antes de destruir
        const currentPlayer = manager.players.get(player.guildId);
        if (currentPlayer) {
            currentPlayer.destroy();
            console.log(`👋 Eu sai da Call ${player.guildId}, por inatividade.`);
        }
        leaveTimeouts.delete(player.guildId);
    }, 3 * 60 * 1000); 

    // Guarda o cronômetro no nosso mapa para podermos cancelar depois se necessário
    leaveTimeouts.set(player.guildId, timeout);
});

// ==========================
// COMMANDS
// ==========================
const commands =[
    { name: 'entrar', description: 'Entrar na call' },
    { name: 'sair', description: 'Sair da call' },
    { name: 'pular', description: 'Pular música' },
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
        console.log('SAFE REPLY ERROR:', err);
    }
}

// ==========================
// LOGIN CHECK
// ==========================
async function checkLogin(uid) {
    const d = await getDoc(doc(db, 'sessoes', uid));
    return d.exists();
}

// ==========================
// READY
// ==========================
client.once('ready', async () => {
    console.log(`✅ ${client.user.tag}`);

    manager.init(client.user.id);

    try {
        const rest = new REST({ version: '10' }).setToken(TOKEN);

        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );

        console.log('✅ Comandos registrados');
    } catch (err) {
        console.log('REGISTER ERROR:', err);
    }
});

// ==========================
// RAW
// ==========================
client.on('raw', d => manager.updateVoiceState(d));

// ==========================
// INTERACTIONS
// ==========================
client.on('interactionCreate', async interaction => {

    // ======================
    // SLASH COMMANDS
    // ======================
    if (interaction.isChatInputCommand()) {
        const command = interaction.commandName;
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;

        // ==================
        // ENTRAR
        // ==================
        if (command === 'entrar') {
            const vc = interaction.member.voice.channel;

            if (!vc) {
                return safeReply(interaction, {
                    content: '❌ Entre em uma call!',
                    ephemeral: true
                });
            }

            // CORREÇÃO: Nomes atualizados para o padrão magmastream
            const player = manager.create({
                guildId: interaction.guild.id,
                voiceId: vc.id,
                textId: interaction.channel.id,
                selfDeafen: true
            });

            player.connect();

            return safeReply(interaction, {
                content: '🎤 Entrei na call!'
            });
        }

        // ==================
        // SAIR
        // ==================
        if (command === 'sair') {
            const player = manager.players.get(guildId);

            if (player) {
                player.destroy();
            }

            return safeReply(interaction, {
                content: '👋 Saí da call!'
            });
        }

        // ==================
        // PULAR
        // ==================
        if (command === 'pular') {
            const player = manager.players.get(guildId);

            if (!player) {
                return safeReply(interaction, {
                    content: '❌ Nada tocando!',
                    ephemeral: true
                });
            }

            player.stop();

            return safeReply(interaction, {
                content: '⏭️ Música pulada!'
            });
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

                if (!res.tracks.length) {
                    return interaction.editReply('❌ Música não encontrada.');
                }

                const track = res.tracks[0];
                player.queue.add(track);

                await interaction.editReply(`✅ Música adicionada: ${track.title}`);

                if (!player.playing && !player.paused) {
                    player.play();
                }

            } catch (err) {
                console.log('TOCAR ERROR:', err);
                return interaction.editReply('❌ Erro ao tocar.');
            }
        }

        // ==================
        // CRIAR CONTA
        // ==================
        if (command === 'criarconta') {
            const modal = new ModalBuilder()
                .setCustomId('modal_criar')
                .setTitle('Criar Conta');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('email')
                        .setLabel('Email')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('senha')
                        .setLabel('Senha')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                )
            );

            return interaction.showModal(modal);
        }

        // ==================
        // LOGIN
        // ==================
        if (command === 'logar') {
            const modal = new ModalBuilder()
                .setCustomId('modal_login')
                .setTitle('Login');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('email')
                        .setLabel('Email')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('senha')
                        .setLabel('Senha')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                )
            );

            return interaction.showModal(modal);
        }

        // ==================
        // LOGOUT
        // ==================
        if (command === 'logout') {
            await deleteDoc(doc(db, 'sessoes', userId));

            return safeReply(interaction, {
                content: '✅ Logout realizado!',
                ephemeral: true
            });
        }

        // ==================
        // CRIAR PLAYLIST
        // ==================
        if (command === 'criarplaylist') {
            if (!(await checkLogin(userId))) {
                return safeReply(interaction, {
                    content: '❌ Faça login primeiro!',
                    ephemeral: true
                });
            }

            const musics = [
                interaction.options.getString('m1'),
                interaction.options.getString('m2'),
                interaction.options.getString('m3')
            ].filter(Boolean);

            await setDoc(doc(db, 'playlists', userId), { musicas: musics });

            return safeReply(interaction, {
                content: '✅ Playlist salva!',
                ephemeral: true
            });
        }

        // ==================
        // REPRO PLAYLIST
        // ==================
        if (command === 'reproplaylist') {
            if (!(await checkLogin(userId))) {
                return safeReply(interaction, {
                    content: '❌ Faça login primeiro!',
                    ephemeral: true
                });
            }

            const playlistDoc = await getDoc(doc(db, 'playlists', userId));

            if (!playlistDoc.exists()) {
                return safeReply(interaction, {
                    content: '❌ Playlist vazia!',
                    ephemeral: true
                });
            }

            const player = manager.players.get(guildId);

            if (!player) {
                return safeReply(interaction, {
                    content: '❌ Use /entrar primeiro!',
                    ephemeral: true
                });
            }

            await interaction.deferReply();

            const musics = playlistDoc.data().musicas ||[];

            for (const music of musics) {
                const res = await manager.search(music, interaction.user);

                if (res.tracks.length) {
                    player.queue.add(res.tracks[0]);
                }
            }

            if (!player.playing && !player.paused) {
                player.play();
            }

            return safeReply(interaction, {
                content: '▶️ Playlist iniciada!'
            });
        }
    }

    // ======================
    // MODALS
    // ======================
    if (interaction.isModalSubmit()) {
        const email = interaction.fields.getTextInputValue('email');
        const senha = interaction.fields.getTextInputValue('senha');

        // ==================
        // CREATE ACCOUNT
        // ==================
        if (interaction.customId === 'modal_criar') {
            try {
                await createUserWithEmailAndPassword(auth, email, senha);
                return safeReply(interaction, {
                    content: '✅ Conta criada!',
                    ephemeral: true
                });
            } catch (err) {
                return safeReply(interaction, {
                    content: `❌ ${err.message}`,
                    ephemeral: true
                });
            }
        }

        // ==================
        // LOGIN
        // ==================
        if (interaction.customId === 'modal_login') {
            try {
                await signInWithEmailAndPassword(auth, email, senha);
                await setDoc(doc(db, 'sessoes', interaction.user.id), { email });

                return safeReply(interaction, {
                    content: '✅ Login realizado!',
                    ephemeral: true
                });
            } catch (err) {
                return safeReply(interaction, {
                    content: `❌ ${err.message}`,
                    ephemeral: true
                });
            }
        }
    }
});

// ==========================
// ANTI CRASH
// ==========================
process.on('unhandledRejection', err => {
    console.log('UNHANDLED:', err);
});

process.on('uncaughtException', err => {
    console.log('UNCAUGHT:', err);
});

client.on('error', err => {
    console.log('CLIENT ERROR:', err);
});

// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
