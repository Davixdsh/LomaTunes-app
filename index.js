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
    Manager
} = require('erela.js');

const http = require('http');

// ==========================
// FIREBASE
// ==========================
const {
    initializeApp
} = require('firebase/app');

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
// LAVALINK
// ==========================
const manager =
    new Manager({

        nodes: [
            {
                host:
                    process.env.LAVALINK_HOST,

                port:
                    Number(
                        process.env.LAVALINK_PORT
                    ),

                password:
                    process.env.LAVALINK_PASSWORD,

                secure: false
            }
        ],

        send(id, payload) {

            const guild =
                client.guilds.cache.get(id);

            if (guild) {

                guild.shard.send(payload);
            }
        }
    });

manager.on(
    'nodeConnect',
    node => {

        console.log(
            '✅ Lavalink conectado'
        );
    }
);

manager.on(
    'nodeError',
    (node, error) => {

        console.log(
            '❌ Lavalink erro:',
            error
        );
    }
);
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
async function safeReply(
    interaction,
    data
) {

    try {

        if (
            interaction.deferred
        ) {

            return await interaction.editReply(
                data
            );
        }

        if (
            interaction.replied
        ) {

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
// READY
// ==========================
client.once(
    'ready',
    async () => {

        console.log(
            `✅ ${client.user.tag}`
        );

        manager.init(
            client.user.id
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
// RAW
// ==========================
client.on(
    'raw',
    d =>
        manager.updateVoiceState(d)
);

// ==========================
// INTERACTIONS
// ==========================
client.on(
    'interactionCreate',
    async interaction => {

        // ======================
        // SLASH COMMANDS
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
                                '❌ Entre em uma call!',
                            flags: 64
                        }
                    );
                }

                const player =
                    manager.create({

                        guild:
                            interaction.guild.id,

                        voiceChannel:
                            vc.id,

                        textChannel:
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
            }

            // ==================
            // SAIR
            // ==================
            if (
                command === 'sair'
            ) {

                const player =
                    manager.players.get(
                        guildId
                    );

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
            if (
                command === 'pular'
            ) {

                const player =
                    manager.players.get(
                        guildId
                    );

                if (!player) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Nada tocando!',
                            flags: 64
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
            if (
                command === 'tocar'
            ) {

                const query =
                    interaction.options.getString(
                        'nome'
                    );

                await interaction.deferReply();

                try {

                    const player =
                        manager.players.get(
                            guildId
                        );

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

                    player.queue.add(
                        track
                    );

                    await interaction.editReply(
                        `✅ Música adicionada: ${track.title}`
                    );

                    if (
                        !player.playing
                        &&
                        !player.paused
                    ) {

                        player.play();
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

                const player =
                    manager.players.get(
                        guildId
                    );

                if (!player) {

                    return safeReply(
                        interaction,
                        {
                            content:
                                '❌ Use /entrar primeiro!',
                            flags: 64
                        }
                    );
                }

                for (const music of musics) {

                    const res =
                        await manager.search(
                            music,
                            interaction.user
                        );

                    if (
                        res.tracks.length
                    ) {

                        player.queue.add(
                            res.tracks[0]
                        );
                    }
                }

                if (
                    !player.playing
                    &&
                    !player.paused
                ) {

                    player.play();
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
