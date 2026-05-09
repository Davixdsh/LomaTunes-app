// ==========================
// IMPORTS
// ==========================
const {
    Client,
    GatewayIntentBits,
    REST,
    Routes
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

const ytdl =
    require('@distube/ytdl-core');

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

        // ======================
        // CONVERTER PARA YOUTUBE
        // ======================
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
                    `${result.title}`,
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

        // ======================
        // VALIDAR URL
        // ======================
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

        // ======================
        // STREAM
        // ======================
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

        // ======================
        // RESOURCE
        // ======================
        const resource =
            createAudioResource(
                audioStream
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
            !interaction.isChatInputCommand()
        ) return;

        const command =
            interaction.commandName;

        const guildId =
            interaction.guild.id;

        // ======================
        // ENTRAR
        // ======================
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
                        '🎤 Entrei na call!'
                }
            );
        }

        // ======================
        // SAIR
        // ======================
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

        // ======================
        // PULAR
        // ======================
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

        // ======================
        // TOCAR
        // ======================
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

                console.log(
                    'COMMAND ERROR:',
                    err
                );

                interaction.followUp({
                    content:
                        '❌ Erro ao adicionar música.',
                    flags: 64
                });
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
