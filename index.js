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
// PLAYDL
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
const { initializeApp } =
    require('firebase/app');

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

const firebaseApp =
    initializeApp({

        apiKey:
            process.env.FIREBASE_API_KEY,

        authDomain:
            process.env.FIREBASE_AUTH_DOMAIN,

        projectId:
            process.env.FIREBASE_PROJECT_ID,

        storageBucket:
            process.env.FIREBASE_STORAGE_BUCKET,

        messagingSenderId:
            process.env
            .FIREBASE_MESSAGING_SENDER_ID,

        appId:
            process.env.FIREBASE_APP_ID
    });

const db =
    getFirestore(firebaseApp);

const auth =
    getAuth(firebaseApp);

// ==========================
// WEB SERVER
// ==========================
http.createServer((req, res) => {

    res.writeHead(200);

    res.end('ONLINE');

}).listen(process.env.PORT || 3000);

// ==========================
// TOKEN
// ==========================
const TOKEN =
    process.env.TOKEN;

if (!TOKEN) {

    console.log(
        '❌ TOKEN NÃO ENCONTRADA'
    );

    process.exit(1);
}

// ==========================
// CLIENT
// ==========================
const client =
    new Client({

        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildVoiceStates
        ]
    });

// ==========================
// QUEUES
// ==========================
const serverQueues =
    new Map();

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
        description: 'Login'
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
                type: 3,
                description: 'Música 1',
                required: true
            },
            {
                name: 'm2',
                type: 3,
                description: 'Música 2',
                required: false
            },
            {
                name: 'm3',
                type: 3,
                description: 'Música 3',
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
// SAFE REPLY
// ==========================
async function safeReply(
    interaction,
    data
) {

    try {

        if (
            interaction.replied
            ||
            interaction.deferred
        ) {

            return await interaction.followUp(
                data
            );

        } else {

            return await interaction.reply(
                data
            );
        }

    } catch (err) {

        console.log(
            'SAFE REPLY ERROR:',
            err
        );
    }
}

// ==========================
// CHECK LOGIN
// ==========================
async function checkLogin(uid) {

    const d =
        await getDoc(
            doc(
                db,
                'sessoes',
                uid
            )
        );

    return d.exists();
}

// ==========================
// SEARCH MUSIC
// ==========================
async function searchMusic(query) {

    const sources = [

        {
            name: 'YouTube',
            source: {
                youtube: 'video'
            }
        },

        {
            name: 'Spotify',
            source: {
                spotify: 'track'
            }
        },

        {
            name: 'Deezer',
            source: {
                deezer: 'track'
            }
        },

        {
            name: 'SoundCloud',
            source: {
                soundcloud: 'tracks'
            }
        }
    ];

    for (const src of sources) {

        try {

            console.log(
                `🔍 Tentando ${src.name}`
            );

            const result =
                await playdl.search(
                    query,
                    {
                        limit: 1,
                        source: src.source
                    }
                );

            if (
                result
                &&
                result.length
            ) {

                console.log(
                    `✅ Encontrado em ${src.name}`
                );

                return result[0];
            }

        } catch (err) {

            console.log(
                `❌ ${src.name}:`,
                err.message
            );
        }
    }

    return null;
}

// ==========================
// PLAY NEXT
// ==========================
async function playNext(
    guildId,
    channel
) {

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
            '⏹️ Fila acabou!'
        );
    }

    queueData.playing = true;

    const music =
        queueData.queue.shift();

    try {

        const result =
            await searchMusic(music);

        if (!result) {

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
                result.url,
                {
                    discordPlayerCompatibility: true
                }
            ).catch(() => null);

        if (!stream) {

            channel.send(
                '❌ Erro no áudio.'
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
            `▶️ Tocando: **${result.title}**`
        );

    } catch (err) {

        console.log(
            'PLAY ERROR:',
            err
        );

        channel.send(
            '❌ Erro ao tocar.'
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
            `✅ ${client.user.tag}`
        );

        try {

            const rest =
                new REST({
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
                '✅ Commands'
            );

        } catch (err) {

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

            const guildId =
                interaction.guild.id;

            const userId =
                interaction.user.id;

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

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Entre em call',
                            flags: 64
                        }
                    );
                }

                joinVoiceChannel({
                    channelId: vc.id,
                    guildId: vc.guild.id,
                    adapterCreator:
                        vc.guild.voiceAdapterCreator
                });

                return safeReply(
                    interaction,
                    {
                        content:
                            '🎤 Entrei'
                    }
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

                return safeReply(
                    interaction,
                    {
                        content:
                            '👋 Saí'
                    }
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

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Nada tocando',
                            flags: 64
                        }
                    );
                }

                sq.player.stop();

                return safeReply(
                    interaction,
                    {
                        content:
                            '⏭️ Pulando'
                    }
                );
            }

            // ==================
            // TOCAR
            // ==================
            if (
                command === 'tocar'
            ) {

                const music =
                    interaction.options.getString(
                        'nome'
                    );

                const conn =
                    getVoiceConnection(
                        guildId
                    );

                if (!conn) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Use /entrar',
                            flags: 64
                        }
                    );
                }

                await interaction.deferReply();

                try {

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
                            queue: [],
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
                            () =>
                            playNext(
                                guildId,
                                interaction.channel
                            )
                        );
                    }

                    sq.queue.push(
                        music
                    );

                    await interaction.editReply(
                        `✅ ${music} adicionada`
                    );

                    if (!sq.playing) {

                        playNext(
                            guildId,
                            interaction.channel
                        );
                    }

                } catch (err) {

                    console.log(err);

                    interaction.followUp({
                        content:
                            '❌ Erro',
                        flags: 64
                    });
                }
            }

            // ==================
            // CRIAR CONTA
            // ==================
            if (
                command === 'criarconta'
            ) {

                const modal =
                    new ModalBuilder()
                    .setCustomId(
                        'modal_cc'
                    )
                    .setTitle(
                        'Criar Conta'
                    );

                modal.addComponents(

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'email'
                        )
                        .setLabel(
                            'Email'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                    ),

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'senha'
                        )
                        .setLabel(
                            'Senha'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                    )
                );

                return interaction.showModal(
                    modal
                );
            }

            // ==================
            // LOGIN
            // ==================
            if (
                command === 'logar'
            ) {

                const modal =
                    new ModalBuilder()
                    .setCustomId(
                        'modal_login'
                    )
                    .setTitle(
                        'Login'
                    );

                modal.addComponents(

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'email'
                        )
                        .setLabel(
                            'Email'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                    ),

                    new ActionRowBuilder()
                    .addComponents(
                        new TextInputBuilder()
                        .setCustomId(
                            'senha'
                        )
                        .setLabel(
                            'Senha'
                        )
                        .setStyle(
                            TextInputStyle.Short
                        )
                    )
                );

                return interaction.showModal(
                    modal
                );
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

                return safeReply(
                    interaction,
                    {
                        content:
                            '👋 Logout',
                        flags: 64
                    }
                );
            }

            // ==================
            // PLAYLIST SAVE
            // ==================
            if (
                command ===
                'criarplaylist'
            ) {

                if (
                    !(await checkLogin(
                        userId
                    ))
                ) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Faça login',
                            flags: 64
                        }
                    );
                }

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
                        musicas:
                            musics
                    }
                );

                return safeReply(
                    interaction,
                    {
                        content:
                            '✅ Playlist salva',
                        flags: 64
                    }
                );
            }

            // ==================
            // PLAYLIST PLAY
            // ==================
            if (
                command ===
                'reproplaylist'
            ) {

                if (
                    !(await checkLogin(
                        userId
                    ))
                ) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Faça login',
                            flags: 64
                        }
                    );
                }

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

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Playlist vazia',
                            flags: 64
                        }
                    );
                }

                const musics =
                    pd.data().musicas || [];

                for (const m of musics) {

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
                            queue: [],
                            playing: false
                        };

                        serverQueues.set(
                            guildId,
                            sq
                        );

                        const conn =
                            getVoiceConnection(
                                guildId
                            );

                        if (conn) {

                            conn.subscribe(
                                player
                            );
                        }

                        player.on(
                            AudioPlayerStatus.Idle,
                            () =>
                            playNext(
                                guildId,
                                interaction.channel
                            )
                        );
                    }

                    sq.queue.push(m);

                    if (!sq.playing) {

                        playNext(
                            guildId,
                            interaction.channel
                        );
                    }
                }

                return safeReply(
                    interaction,
                    {
                        content:
                            '▶️ Playlist iniciada'
                    }
                );
            }
        }

        // ======================
        // MODALS
        // ======================
        if (
            interaction.isModalSubmit()
        ) {

            const id =
                interaction.customId;

            const email =
                interaction.fields
                .getTextInputValue(
                    'email'
                );

            const senha =
                interaction.fields
                .getTextInputValue(
                    'senha'
                );

            // ==================
            // CREATE ACCOUNT
            // ==================
            if (
                id === 'modal_cc'
            ) {

                try {

                    await createUserWithEmailAndPassword(
                        auth,
                        email,
                        senha
                    );

                    return safeReply(
                        interaction,
                        {
                            content:
                                '✅ Conta criada',
                            flags: 64
                        }
                    );

                } catch (err) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                `❌ ${err.message}`,
                            flags: 64
                        }
                    );
                }
            }

            // ==================
            // LOGIN
            // ==================
            if (
                id ===
                'modal_login'
            ) {

                try {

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
                            email
                        }
                    );

                    return safeReply(
                        interaction,
                        {
                            content:
                                '✅ Login feito',
                            flags: 64
                        }
                    );

                } catch (err) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                `❌ ${err.message}`,
                            flags: 64
                        }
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

client.on(
    'error',
    err => {

        console.log(
            'CLIENT ERROR:',
            err
        );
    }
);






// ==========================
// LOGIN
// ==========================
client.login(TOKEN);
