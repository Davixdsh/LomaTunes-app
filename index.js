// ==========================
// IMPORTS
// ==========================
const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');

const {
    joinVoiceChannel,
    getVoiceConnection,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior
} = require('@discordjs/voice');

const http = require('http');
const playdl = require('play-dl');
const ffmpeg = require('ffmpeg-static');

// ==========================
// FFMPEG
// ==========================
process.env.FFMPEG_PATH = ffmpeg;

// ==========================
// FIREBASE
// ==========================
const { initializeApp } = require('firebase/app');

const {
    getFirestore,
    doc,
    setDoc,
    deleteDoc,
    getDocs,
    getDoc,
    collection
} = require('firebase/firestore');

const {
    getAuth,
    createUserWithEmailAndPassword,
    signInWithEmailAndPassword
} = require('firebase/auth');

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
// SERVIDOR WEB
// ==========================
http.createServer((req, res) => {
    res.writeHead(200);
    res.end('Bot Online');
}).listen(process.env.PORT || 3000);

// ==========================
// TOKEN
// ==========================
const TOKEN = process.env.TOKEN;

if (!TOKEN) {
    console.error('❌ TOKEN não encontrada!');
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

const serverQueues = new Map();

// ==========================
// COMANDOS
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
        name: 'criarconta',
        description: 'Criar conta'
    },
    {
        name: 'logar',
        description: 'Fazer login'
    },
    {
        name: 'logout',
        description: 'Logout'
    },
    {
        name: 'importplaylist',
        description: 'Importar playlist'
    },
    {
        name: 'criarplaylist',
        description: 'Salvar músicas',
        options: [
            {
                name: 'm1',
                description: 'Link 1',
                type: 3,
                required: true
            },
            {
                name: 'm2',
                description: 'Link 2',
                type: 3,
                required: false
            },
            {
                name: 'm3',
                description: 'Link 3',
                type: 3,
                required: false
            }
        ]
    },
    {
        name: 'reproplaylist',
        description: 'Tocar playlist'
    }
];

// ==========================
// CHECK LOGIN
// ==========================
async function checkLogin(uid) {

    const d = await getDoc(
        doc(db, 'sessoes', uid)
    );

    return d.exists();
}

// ==========================
// PLAYER
// ==========================
async function playNext(guildId, channel) {

    const queueData = serverQueues.get(guildId);

    if (!queueData || queueData.queue.length === 0) {

        if (queueData) {
            queueData.playing = false;
        }

        return channel.send('⏹️ Playlist acabou!');
    }

    queueData.playing = true;

    const music = queueData.queue.shift();

    try {

        const result = await playdl.search(
            music,
            {
                limit: 1
            }
        );

        if (!result || !result.length) {

            channel.send(`❌ Não achei: ${music}`);

            return playNext(guildId, channel);
        }

        const stream = await playdl.stream(
            result[0].url
        ).catch(err => {

            console.log(err);

            return null;
        });

        if (!stream) {

            channel.send(
                '❌ Erro ao carregar áudio.'
            );

            return playNext(guildId, channel);
        }

        const resource = createAudioResource(
            stream.stream,
            {
                inputType: stream.type
            }
        );

        queueData.player.play(resource);

        channel.send(
            `▶️ Tocando: **${result[0].title}**`
        );

    } catch (err) {

        console.log(err);

        channel.send(
            `❌ Erro: ${err.message}`
        );

        playNext(guildId, channel);
    }
}

// ==========================
// READY
// ==========================
client.once('ready', async () => {

    console.log(
        `✅ Logado como ${client.user.tag}`
    );

    try {

        const rest = new REST({
            version: '10'
        }).setToken(TOKEN);

        await rest.put(
            Routes.applicationCommands(
                client.user.id
            ),
            {
                body: commands
            }
        );

        console.log(
            '✅ Comandos registrados!'
        );

    } catch (err) {

        console.log(
            '❌ Erro ao registrar comandos'
        );

        console.log(err);
    }

    // Reconectar calls

    try {

        const snapshot = await getDocs(
            collection(db, 'voiceChannels')
        );

        snapshot.forEach(data => {

            const dt = data.data();

            const guild =
                client.guilds.cache.get(
                    dt.guildId
                );

            if (!guild) return;

            const channel =
                guild.channels.cache.get(
                    dt.channelId
                );

            if (!channel) return;

            joinVoiceChannel({
                channelId: channel.id,
                guildId: guild.id,
                adapterCreator:
                    guild.voiceAdapterCreator
            });

        });

    } catch (err) {

        console.log(
            '❌ Erro ao restaurar calls'
        );
    }
});

// ==========================
// INTERACTIONS
// ==========================
client.on(
    'interactionCreate',
    async interaction => {

        // ======================
        // COMANDOS
        // ======================
        if (interaction.isChatInputCommand()) {

            const command =
                interaction.commandName;

            const userId =
                interaction.user.id;

            const guildId =
                interaction.guild.id;

            // ==================
            // ENTRAR
            // ==================
            if (command === 'entrar') {

                const vc =
                    interaction.member.voice.channel;

                if (!vc) {

                    return interaction.reply({
                        content:
                            '❌ Entre em uma call!',
                        flags: 64
                    });
                }

                joinVoiceChannel({
                    channelId: vc.id,
                    guildId: vc.guild.id,
                    adapterCreator:
                        vc.guild.voiceAdapterCreator
                });

                await setDoc(
                    doc(
                        db,
                        'voiceChannels',
                        vc.guild.id
                    ),
                    {
                        guildId: vc.guild.id,
                        channelId: vc.id
                    }
                );

                return interaction.reply(
                    '🎤 Entrei na call!'
                );
            }

            // ==================
            // SAIR
            // ==================
            if (command === 'sair') {

                const conn =
                    getVoiceConnection(
                        guildId
                    );

                if (conn) {
                    conn.destroy();
                }

                serverQueues.delete(
                    guildId
                );

                await deleteDoc(
                    doc(
                        db,
                        'voiceChannels',
                        guildId
                    )
                );

                return interaction.reply(
                    '👋 Saí da call!'
                );
            }

            // ==================
            // PULAR
            // ==================
            if (command === 'pular') {

                const sq =
                    serverQueues.get(
                        guildId
                    );

                if (!sq || !sq.playing) {

                    return interaction.reply({
                        content:
                            '❌ Nada tocando!',
                        flags: 64
                    });
                }

                sq.player.stop();

                return interaction.reply(
                    '⏭️ Pulando...'
                );
            }

            // ==================
            // CRIAR CONTA
            // ==================
            if (command === 'criarconta') {

                const button =
                    new ActionRowBuilder()
                    .addComponents(
                        new ButtonBuilder()
                        .setCustomId(
                            'b_cc'
                        )
                        .setLabel(
                            'Criar Conta'
                        )
                        .setStyle(
                            ButtonStyle.Success
                        )
                    );

                return interaction.reply({
                    content:
                        'Clique abaixo para criar conta:',
                    components: [button],
                    flags: 64
                });
            }

            // ==================
            // LOGIN
            // ==================
            if (command === 'logar') {

                const button =
                    new ActionRowBuilder()
                    .addComponents(
                        new ButtonBuilder()
                        .setCustomId(
                            'b_lg'
                        )
                        .setLabel(
                            'Fazer Login'
                        )
                        .setStyle(
                            ButtonStyle.Primary
                        )
                    );

                return interaction.reply({
                    content:
                        'Clique abaixo para logar:',
                    components: [button],
                    flags: 64
                });
            }

            // ==================
            // LOGOUT
            // ==================
            if (command === 'logout') {

                await deleteDoc(
                    doc(
                        db,
                        'sessoes',
                        userId
                    )
                );

                return interaction.reply({
                    content:
                        '👋 Logout realizado!',
                    flags: 64
                });
            }

            // ==================
            // CHECK LOGIN
            // ==================
            if (
                [
                    'criarplaylist',
                    'importplaylist',
                    'reproplaylist'
                ].includes(command)
                &&
                !(await checkLogin(userId))
            ) {

                return interaction.reply({
                    content:
                        '❌ Faça login primeiro!',
                    flags: 64
                });
            }

            // ==================
            // CRIAR PLAYLIST
            // ==================
            if (
                command === 'criarplaylist'
            ) {

                const musics = [
                    interaction.options.getString(
                        'm1'
                    ),
                    interaction.options.getString(
                        'm2'
                    ),
                    interaction.options.getString(
                        'm3'
                    )
                ].filter(Boolean);

                await setDoc(
                    doc(
                        db,
                        'playlists',
                        userId
                    ),
                    {
                        musicas: musics
                    },
                    {
                        merge: true
                    }
                );

                return interaction.reply({
                    content:
                        '✅ Playlist salva!',
                    flags: 64
                });
            }

            // ==================
            // IMPORT PLAYLIST
            // ==================
            if (
                command === 'importplaylist'
            ) {

                const buttons =
                    new ActionRowBuilder()
                    .addComponents(

                        new ButtonBuilder()
                        .setCustomId(
                            'i_yt'
                        )
                        .setLabel(
                            'YouTube'
                        )
                        .setEmoji('🔴')
                        .setStyle(
                            ButtonStyle.Danger
                        ),

                        new ButtonBuilder()
                        .setCustomId(
                            'i_sp'
                        )
                        .setLabel(
                            'Spotify'
                        )
                        .setEmoji('🟢')
                        .setStyle(
                            ButtonStyle.Success
                        ),

                        new ButtonBuilder()
                        .setCustomId(
                            'i_dz'
                        )
                        .setLabel(
                            'Deezer'
                        )
                        .setEmoji('🟣')
                        .setStyle(
                            ButtonStyle.Primary
                        ),

                        new ButtonBuilder()
                        .setCustomId(
                            'i_sc'
                        )
                        .setLabel(
                            'SoundCloud'
                        )
                        .setEmoji('⚪')
                        .setStyle(
                            ButtonStyle.Secondary
                        )
                    );

                return interaction.reply({
                    content:
                        '🎧 Escolha a plataforma:',
                    components: [buttons],
                    flags: 64
                });
            }

            // ==================
            // REPRODUZIR
            // ==================
            if (
                command === 'reproplaylist'
            ) {

                const conn =
                    getVoiceConnection(
                        guildId
                    );

                if (!conn) {

                    return interaction.reply({
                        content:
                            '❌ Use /entrar primeiro!',
                        flags: 64
                    });
                }

                await interaction.reply(
                    '🔍 Procurando músicas...'
                );

                try {

                    const pd =
                        await getDoc(
                            doc(
                                db,
                                'playlists',
                                userId
                            )
                        );

                    if (!pd.exists()) {

                        return interaction.editReply(
                            '❌ Playlist vazia.'
                        );
                    }

                    const musics =
                        pd.data().musicas || [];

                    let sq =
                        serverQueues.get(
                            guildId
                        );

                    if (!sq) {

                        const player =
                            createAudioPlayer({
                                behaviors: {
                                    noSubscriber:
                                    NoSubscriberBehavior.Play
                                }
                            });

                        sq = {
                            player,
                            queue: [...musics],
                            playing: false
                        };

                        serverQueues.set(
                            guildId,
                            sq
                        );

                        conn.subscribe(
                            player
                        );

                        player.on(
                            AudioPlayerStatus.Idle,
                            () =>
                            playNext(
                                guildId,
                                interaction.channel
                            )
                        );

                        player.on(
                            'error',
                            err => {

                                console.log(
                                    'PLAYER ERROR:',
                                    err
                                );

                                playNext(
                                    guildId,
                                    interaction.channel
                                );
                            }
                        );

                        await interaction.editReply(
                            `▶️ Tocando ${musics.length} músicas!`
                        );

                        playNext(
                            guildId,
                            interaction.channel
                        );

                    } else {

                        sq.queue.push(
                            ...musics
                        );

                        await interaction.editReply(
                            `➕ ${musics.length} músicas adicionadas!`
                        );

                        if (
                            !sq.playing
                        ) {

                            playNext(
                                guildId,
                                interaction.channel
                            );
                        }
                    }

                } catch (err) {

                    console.log(err);

                    interaction.editReply(
                        '❌ Erro ao buscar playlist.'
                    );
                }
            }
        }

        // ======================
        // BOTÕES
        // ======================
        if (interaction.isButton()) {

            const id =
                interaction.customId;

            // LOGIN / CONTA

            if (
                id === 'b_cc'
                ||
                id === 'b_lg'
            ) {

                const modal =
                    new ModalBuilder()
                    .setCustomId(
                        id === 'b_lg'
                        ? 'm_lg'
                        : 'm_cc'
                    )
                    .setTitle(
                        id === 'b_lg'
                        ? 'Login'
                        : 'Criar Conta'
                    );

                modal.addComponents(

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'e'
                        )
                        .setLabel(
                            'Email'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                        .setRequired(true)
                    ),

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            's'
                        )
                        .setLabel(
                            'Senha'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                        .setRequired(true)
                    )
                );

                return interaction.showModal(
                    modal
                );
            }

            // IMPORTAR PLAYLIST

            if (id.startsWith('i_')) {

                const modal =
                    new ModalBuilder()
                    .setCustomId(
                        'm_i'
                    )
                    .setTitle(
                        'Importar Playlist'
                    );

                modal.addComponents(

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'l'
                        )
                        .setLabel(
                            'Cole o link'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                        .setRequired(true)
                    )
                );

                return interaction.showModal(
                    modal
                );
            }
        }

        // ======================
        // MODAL
        // ======================
        if (
            interaction.isModalSubmit()
        ) {

            const id =
                interaction.customId;

            // LOGIN / CONTA

            if (
                id === 'm_cc'
                ||
                id === 'm_lg'
            ) {

                const email =
                    interaction.fields
                    .getTextInputValue(
                        'e'
                    );

                const senha =
                    interaction.fields
                    .getTextInputValue(
                        's'
                    );

                await interaction.reply({
                    content:
                        '⏳ Processando...',
                    flags: 64
                });

                try {

                    if (id === 'm_cc') {

                        await createUserWithEmailAndPassword(
                            auth,
                            email,
                            senha
                        );

                        return interaction.editReply(
                            '✅ Conta criada!'
                        );

                    } else {

                        await signInWithEmailAndPassword(
                            auth,
                            email,
                            senha
                        );

                        await setDoc(
                            doc(
                                db,
                                'sessoes',
                                interaction.user.id
                            ),
                            {
                                email,
                                logado: true
                            }
                        );

                        return interaction.editReply(
                            `✅ Logado como ${email}`
                        );
                    }

                } catch (err) {

                    console.log(err);

                    return interaction.editReply(
                        `❌ ${err.message}`
                    );
                }
            }

            // IMPORTAR PLAYLIST

            if (id === 'm_i') {

                const link =
                    interaction.fields
                    .getTextInputValue(
                        'l'
                    );

                await interaction.reply({
                    content:
                        '⏳ Importando playlist...',
                    flags: 64
                });

                try {

                    const docRef =
                        doc(
                            db,
                            'playlists',
                            interaction.user.id
                        );

                    const pDoc =
                        await getDoc(
                            docRef
                        );

                    let arrayMusicas =
                        (
                            pDoc.exists()
                            &&
                            pDoc.data().musicas
                        )
                        ?
                        pDoc.data().musicas
                        :
                        [];

                    arrayMusicas.push(
                        link
                    );

                    await setDoc(
                        docRef,
                        {
                            musicas:
                            arrayMusicas
                        },
                        {
                            merge: true
                        }
                    );

                    return interaction.editReply(
                        '✅ Playlist importada!'
                    );

                } catch (err) {

                    console.log(err);

                    return interaction.editReply(
                        '❌ Erro ao importar playlist.'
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

        console.error(
            '❌ Unhandled Rejection:',
            err
        );
    }
);

process.on(
    'uncaughtException',
    err => {

        console.error(
            '❌ Uncaught Exception:',
            err
        );
    }
);

client.on(
    'error',
    err => {

        console.error(
            '❌ Discord Client Error:',
            err
        );
    }
);

// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
