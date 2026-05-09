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

const {
    joinVoiceChannel,
    getVoiceConnection,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    VoiceConnectionStatus,
    entersState,
    StreamType
} = require('@discordjs/voice');

const http = require('http');

process.env.FFMPEG_PATH =
    require('ffmpeg-static');

const playdl =
    require('play-dl').default
    ||
    require('play-dl');

const ytdl =
    require('@distube/ytdl-core');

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

// ==========================
// FIREBASE CONFIG
// ==========================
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
// WEB SERVER
// ==========================
http.createServer((req, res) => {

    res.writeHead(200);

    res.end('ONLINE');

}).listen(process.env.PORT || 3000);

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
    },

    {
        name: 'importplaylist',
        description: 'Importar playlist'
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

        if (interaction.deferred) {

            return await interaction.editReply(
                data
            );
        }

        if (interaction.replied) {

            return await interaction.followUp(
                data
            );
        }

        return await interaction.reply(
            data
        );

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
                `🔍 Buscando em ${src.name}`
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
            '⏹️ Fila finalizada!'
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

        let finalUrl =
            result.url;

        if (
            !finalUrl.includes(
                'youtube.com'
            )
            &&
            !finalUrl.includes(
                'youtu.be'
            )
        ) {

            console.log(
                '🔄 Convertendo para YouTube'
            );

            const ytSearch =
                await playdl.search(
                    result.title,
                    {
                        limit: 1,
                        source: {
                            youtube: 'video'
                        }
                    }
                );

            if (
                !ytSearch
                ||
                !ytSearch.length
            ) {

                channel.send(
                    '❌ Não consegui converter.'
                );

                return playNext(
                    guildId,
                    channel
                );
            }

            finalUrl =
                ytSearch[0].url;
        }

        console.log(
            '🎵 URL:',
            finalUrl
        );

        if (
            !ytdl.validateURL(
                finalUrl
            )
        ) {

            channel.send(
                '❌ URL inválida.'
            );

            return playNext(
                guildId,
                channel
            );
        }

        let audioStream;

        try {

            audioStream =
                ytdl(
                    finalUrl,
                    {
                        filter:
                            'audioonly',

                        quality:
                            'highestaudio',

                        highWaterMark:
                            1 << 25
                    }
                );

        } catch (err) {

            console.log(
                'YTDL ERROR:',
                err
            );

            channel.send(
                '❌ Erro ao gerar áudio.'
            );

            return playNext(
                guildId,
                channel
            );
        }

        const resource =
            createAudioResource(
                audioStream,
                {
                    inputType:
                        StreamType.Arbitrary
                }
            );

        console.log(
            '▶️ INICIANDO PLAYER'
        );

        queueData.player.play(
            resource
        );

        console.log(
            '✅ PLAYER PLAY EXECUTADO'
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
                '✅ Comandos registrados'
            );

        } catch (err) {

            console.log(
                'REGISTER ERROR:',
                err
            );
        }
    }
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
                                '❌ Entre em uma call!',
                            flags: 64
                        }
                    );
                }

                const connection =
                    joinVoiceChannel({
                        channelId: vc.id,
                        guildId: vc.guild.id,
                        adapterCreator:
                            vc.guild.voiceAdapterCreator
                    });

                try {

                    await entersState(
                        connection,
                        VoiceConnectionStatus.Ready,
                        30000
                    );

                    console.log(
                        '✅ VOICE READY'
                    );

                } catch (err) {

                    console.log(
                        'VOICE ERROR:',
                        err
                    );

                    connection.destroy();

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Erro ao conectar na call.',
                            flags: 64
                        }
                    );
                }

                return safeReply(
                    interaction,
                    {
                        content:
                            '🎤 Entrei na call!'
                    }
                );
            }

            // RESTANTE DO CÓDIGO CONTINUA IGUAL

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
                            '👋 Saí da call!'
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
                                '❌ Nada tocando!',
                            flags: 64
                        }
                    );
                }

                sq.player.stop();

                return safeReply(
                    interaction,
                    {
                        content:
                            '⏭️ Pulando...'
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
                                '❌ Use /entrar primeiro!',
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
                    }

                    sq.queue.push(
                        music
                    );

                    await interaction.editReply(
                        `✅ Música adicionada: ${music}`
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
                            '❌ Erro ao adicionar música.',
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
                        'modal_criar'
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
                        .setRequired(true)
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
                        .setRequired(true)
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
                        .setRequired(true)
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
                        .setRequired(true)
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
                            '✅ Logout realizado!',
                        flags: 64
                    }
                );
            }

            // ==================
            // CRIAR PLAYLIST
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
                                '❌ Faça login primeiro!',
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
                            '✅ Playlist salva!',
                        flags: 64
                    }
                );
            }

            // ==================
            // REPRO PLAYLIST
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
                                '❌ Faça login primeiro!',
                            flags: 64
                        }
                    );
                }

                const playlistDoc =
                    await getDoc(
                        doc(
                            db,
                            'playlists',
                            userId
                        )
                    );

                if (
                    !playlistDoc.exists()
                ) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Playlist vazia!',
                            flags: 64
                        }
                    );
                }

                const musics =
                    playlistDoc.data()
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

                sq.queue.push(
                    ...musics
                );

                if (!sq.playing) {

                    playNext(
                        guildId,
                        interaction.channel
                    );
                }

                return safeReply(
                    interaction,
                    {
                        content:
                            '▶️ Playlist iniciada!'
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
                interaction.customId ===
                'modal_criar'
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
                                '✅ Conta criada!',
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
                interaction.customId ===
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
                                '✅ Login realizado!',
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
