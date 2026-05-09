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

const playdl =
    require('play-dl').default
    ||
    require('play-dl');

const ffmpeg = require('ffmpeg-static');

// ==========================
// FFMPEG
// ==========================
process.env.FFMPEG_PATH = ffmpeg;

// ==========================
// PLAY-DL
// ==========================
playdl.setToken({
    youtube: {
        cookie:
            process.env.YOUTUBE_COOKIE || ''
    }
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
    messagingSenderId:
        process.env.FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.FIREBASE_APP_ID
});

const db = getFirestore(firebaseApp);
const auth = getAuth(firebaseApp);

// ==========================
// WEB SERVER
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

    console.error(
        '❌ TOKEN não encontrada!'
    );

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
        description: 'Reproduzir playlist'
    }
];

// ==========================
// LOGIN CHECK
// ==========================
async function checkLogin(uid) {

    const d = await getDoc(
        doc(db, 'sessoes', uid)
    );

    return d.exists();
}

// ==========================
// PLAY NEXT
// ==========================
async function playNext(guildId, channel) {

    const queueData =
        serverQueues.get(guildId);

    if (
        !queueData
        ||
        queueData.queue.length === 0
    ) {

        if (queueData) {
            queueData.playing = false;
        }

        return channel.send(
            '⏹️ Playlist acabou!'
        );
    }

    queueData.playing = true;

    const music =
        queueData.queue.shift();

    try {

        let result;

        try {

            result = await playdl.search(
                music,
                {
                    limit: 1,
                    source: {
                        youtube: 'video'
                    }
                }
            );

        } catch (err) {

            console.log(
                'SEARCH ERROR:',
                err
            );

            channel.send(
                '❌ Erro ao buscar música.'
            );

            return playNext(
                guildId,
                channel
            );
        }

        if (
            !result
            ||
            !result.length
        ) {

            channel.send(
                `❌ Não achei: ${music}`
            );

            return playNext(
                guildId,
                channel
            );
        }

        const stream =
            await playdl.stream(
                result[0].url,
                {
                    discordPlayerCompatibility: true
                }
            ).catch(err => {

                console.log(
                    'STREAM ERROR:',
                    err
                );

                return null;
            });

        if (!stream) {

            channel.send(
                '❌ Erro ao carregar áudio.'
            );

            return playNext(
                guildId,
                channel
            );
        }

        const resource =
            createAudioResource(
                stream.stream,
                {
                    inputType: stream.type
                }
            );

        queueData.player.play(
            resource
        );

        channel.send(
            `▶️ Tocando: **${result[0].title}**`
        );

    } catch (err) {

        console.log(
            'PLAY ERROR:',
            err
        );

        channel.send(
            `❌ ${err.message}`
        );

        playNext(
            guildId,
            channel
        );
    }
}

// ==========================
// READY
// ==========================
client.once(
    'ready',
    async () => {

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
    }
);

// ==========================
// INTERACTIONS
// ==========================
client.on(
    'interactionCreate',
    async interaction => {

        // ======================
        // COMMANDS
        // ======================
        if (
            interaction.isChatInputCommand()
        ) {

            const command =
                interaction.commandName;

            const userId =
                interaction.user.id;

            const guildId =
                interaction.guild.id;

            // ==================
            // ENTRAR
            // ==================
            if (
                command === 'entrar'
            ) {

                const vc =
                    interaction.member
                    .voice.channel;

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
                        vc.guild
                        .voiceAdapterCreator
                });

                return interaction.reply(
                    '🎤 Entrei na call!'
                );
            }

            // ==================
            // SAIR
            // ==================
            if (
                command === 'sair'
            ) {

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

                return interaction.reply(
                    '👋 Saí da call!'
                );
            }

            // ==================
            // PULAR
            // ==================
            if (
                command === 'pular'
            ) {

                const sq =
                    serverQueues.get(
                        guildId
                    );

                if (
                    !sq
                    ||
                    !sq.playing
                ) {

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
            if (
                command === 'criarconta'
            ) {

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
            if (
                command === 'logar'
            ) {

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
            if (
                command === 'logout'
            ) {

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
                command ===
                'reproplaylist'
                &&
                !(await checkLogin(
                    userId
                ))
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
                command ===
                'criarplaylist'
            ) {

                const musics = [
                    interaction.options
                    .getString('m1'),

                    interaction.options
                    .getString('m2'),

                    interaction.options
                    .getString('m3')
                ].filter(Boolean);

                await setDoc(
                    doc(
                        db,
                        'playlists',
                        userId
                    ),
                    {
                        musicas:
                            musics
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
            // PLAYLIST
            // ==================
            if (
                command ===
                'reproplaylist'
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

                    if (
                        !pd.exists()
                    ) {

                        return interaction.editReply(
                            '❌ Playlist vazia.'
                        );
                    }

                    const musics =
                        pd.data()
                        .musicas || [];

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
                            queue:
                                [...musics],
                            playing:
                                false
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
