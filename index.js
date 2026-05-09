const { Client, GatewayIntentBits, REST, Routes, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus, NoSubscriberBehavior } = require('@discordjs/voice');
const http = require('http');
const playdl = require('play-dl');

// FFMPEG
const ffmpegPath = require('ffmpeg-static');
process.env.FFMPEG_PATH = ffmpegPath;

// FIREBASE
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');
const { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword } = require('firebase/auth');

const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  projectId: process.env.FIREBASE_PROJECT_ID,
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.FIREBASE_APP_ID
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const auth = getAuth(app); 

// SERVIDOR RENDER
http.createServer((req, res) => { res.writeHead(200); res.end('Bot Online!'); }).listen(process.env.PORT || 3000);

const TOKEN = process.env.TOKEN; 
const serverQueues = new Map();
const client = new Client({ intents:[ GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages ] });

const commands =[
    { name: 'entrar', description: 'Faz o bot entrar na call.' },
    { name: 'sair', description: 'Faz o bot sair da call e limpar a fila.' },
    { name: 'pular', description: 'Pula para a próxima música da fila.' },
    { name: 'criarconta', description: 'Cria uma nova conta no banco de dados.' },
    { name: 'logar', description: 'Entrar na sua conta para usar playlists.' },
    { name: 'logout', description: 'Sair da sua conta atual.' },
    { name: 'importplaylist', description: 'Importa uma playlist usando link (Requer Login).' },
    {
        name: 'criarplaylist',
        description: 'Salva músicas na memória (Requer Login).',
        options:[
            { name: 'musica1', description: 'Nome ou link', type: 3, required: true },
            { name: 'musica2', description: 'Nome ou link', type: 3, required: false },
            { name: 'musica3', description: 'Nome ou link', type: 3, required: false }
        ]
    },
    { name: 'reproplaylist', description: 'Toca as músicas da sua playlist salva (Requer Login).' }
];

// FUNÇÃO: VERIFICA SE ESTÁ LOGADO
async function checkLogin(userId) {
    const docRef = await getDoc(doc(db, 'sessoes', userId));
    return docRef.exists();
}

// FUNÇÃO: TOCAR MÚSICA
async function playNext(guildId, textChannel) {
    const serverQueue = serverQueues.get(guildId);
    if (!serverQueue || serverQueue.queue.length === 0) {
        if (serverQueue) serverQueue.playing = false;
        return textChannel.send('⏹️ A playlist acabou!');
    }
    serverQueue.playing = true;
    const songName = serverQueue.queue.shift();

    try {
        const searchResults = await playdl.search(songName, { limit: 1 });
        if (!searchResults || searchResults.length === 0) {
            textChannel.send(`❌ Não achei: **${songName}**`);
            return playNext(guildId, textChannel); 
        }
        const video = searchResults[0];
        const stream = await playdl.stream(video.url);
        const resource = createAudioResource(stream.stream, { inputType: stream.type });

        serverQueue.player.play(resource);
        textChannel.send(`▶️ Tocando agora: **${video.title}**`);
    } catch (error) {
        textChannel.send(`❌ Erro ao tocar **${songName}**.\n\`Motivo: ${error.message}\``);
        playNext(guildId, textChannel); 
    }
}

client.once('ready', async () => {
    console.log(`✅ Bot online como ${client.user.tag}`);
    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try { await rest.put(Routes.applicationCommands(client.user.id), { body: commands }); } catch (e) {}

    // Reconectar calls
    try {
        const snapshot = await getDocs(collection(db, 'voiceChannels'));
        snapshot.forEach((document) => {
            const data = document.data();
            const guild = client.guilds.cache.get(data.guildId);
            if (guild) {
                const channel = guild.channels.cache.get(data.channelId);
                if (channel) joinVoiceChannel({ channelId: channel.id, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator });
            }
        });
    } catch (e) {}
});

client.on('interactionCreate', async interaction => {
    
    // ==========================================
    // 1. COMANDOS DE BARRA (/)
    // ==========================================
    if (interaction.isChatInputCommand()) {
        
        if (interaction.commandName === 'entrar') {
            const voiceChannel = interaction.member.voice.channel;
            if (!voiceChannel) return interaction.reply({ content: '❌ Você precisa estar em um canal de voz!', ephemeral: true });
            joinVoiceChannel({ channelId: voiceChannel.id, guildId: voiceChannel.guild.id, adapterCreator: voiceChannel.guild.voiceAdapterCreator });
            await setDoc(doc(db, 'voiceChannels', voiceChannel.guild.id), { guildId: voiceChannel.guild.id, channelId: voiceChannel.id });
            await interaction.reply(`🎤 Entrei em **${voiceChannel.name}**!`);
        }

        if (interaction.commandName === 'sair') {
            const connection = getVoiceConnection(interaction.guild.id);
            if (connection) connection.destroy();
            serverQueues.delete(interaction.guild.id);
            await deleteDoc(doc(db, 'voiceChannels', interaction.guild.id));
            await interaction.reply('👋 Saí da call e limpei a fila de músicas!');
        }

        if (interaction.commandName === 'pular') {
            const serverQueue = serverQueues.get(interaction.guild.id);
            if (!serverQueue || !serverQueue.playing) return interaction.reply({ content: '❌ Não tem música tocando!', ephemeral: true });
            serverQueue.player.stop(); 
            await interaction.reply('⏭️ Pulando para a próxima música...');
        }

        // --- SISTEMA DE CONTAS ---
        if (interaction.commandName === 'criarconta') {
            const botao = new ButtonBuilder().setCustomId('btn_criar_conta').setLabel('Formulário de Cadastro').setStyle(ButtonStyle.Success);
            await interaction.reply({ content: 'Clique abaixo para criar sua conta:', components: [new ActionRowBuilder().addComponents(botao)], ephemeral: true });
        }

        if (interaction.commandName === 'logar') {
            const botao = new ButtonBuilder().setCustomId('btn_logar').setLabel('Fazer Login').setStyle(ButtonStyle.Primary);
            await interaction.reply({ content: 'Clique abaixo para entrar na sua conta:', components:[new ActionRowBuilder().addComponents(botao)], ephemeral: true });
        }

        if (interaction.commandName === 'logout') {
            await deleteDoc(doc(db, 'sessoes', interaction.user.id));
            await interaction.reply({ content: '👋 Você saiu da sua conta com sucesso!', ephemeral: true });
        }

        // --- COMANDOS PROTEGIDOS POR LOGIN ---
        if (interaction.commandName === 'criarplaylist') {
            if (!(await checkLogin(interaction.user.id))) return interaction.reply({ content: '❌ Você precisa usar `/logar` primeiro!', ephemeral: true });
            
            const listaMusicas =[ interaction.options.getString('musica1'), interaction.options.getString('musica2'), interaction.options.getString('musica3') ].filter(m => m !== null);
            await setDoc(doc(db, 'playlists', interaction.user.id), { musicas: listaMusicas }, { merge: true });
            await interaction.reply({ content: `✅ Músicas salvas na sua playlist!`, ephemeral: true });
        }

        if (interaction.commandName === 'importplaylist') {
            if (!(await checkLogin(interaction.user.id))) return interaction.reply({ content: '❌ Faça `/logar` primeiro para importar playlists!', ephemeral: true });

            const btnYT = new ButtonBuilder().setCustomId('btn_import_youtube').setLabel('YouTube').setEmoji('🔴').setStyle(ButtonStyle.Danger); 
            const btnSpot = new ButtonBuilder().setCustomId('btn_import_spotify').setLabel('Spotify').setEmoji('🟢').setStyle(ButtonStyle.Success);
            const btnDeez = new ButtonBuilder().setCustomId('btn_import_deezer').setLabel('Deezer').setEmoji('🟣').setStyle(ButtonStyle.Primary); 
            const btnSC = new ButtonBuilder().setCustomId('btn_import_soundcloud').setLabel('SoundCloud').setEmoji('⚪').setStyle(ButtonStyle.Secondary); 

            await interaction.reply({
                content: '🎧 **De onde importar a Playlist?**\n*Escolha a plataforma clicando nos botões:*',
                components:[new ActionRowBuilder().addComponents(btnYT, btnSpot, btnDeez, btnSC)],
                ephemeral: true
            });
        }

        if (interaction.commandName === 'reproplaylist') {
            if (!(await checkLogin(interaction.user.id))) return interaction.reply({ content: '❌ Use `/logar` primeiro!', ephemeral: true });
            
            const connection = getVoiceConnection(interaction.guild.id);
            if (!connection) return interaction.reply({ content: '❌ Peça para eu `/entrar` primeiro!', ephemeral: true });
            
            await interaction.reply('🔍 Buscando suas músicas...');
            try {
                const playlistDoc = await getDoc(doc(db, 'playlists', interaction.user.id));
                if (!playlistDoc.exists()) return interaction.editReply('❌ Você não tem nenhuma playlist.');
                const musicas = playlistDoc.data().musicas;

                let serverQueue = serverQueues.get(interaction.guild.id);
                if (!serverQueue) {
                    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
                    serverQueue = { player: player, queue:[...musicas], playing: false };
                    serverQueues.set(interaction.guild.id, serverQueue);
                    connection.subscribe(player);

                    player.on(AudioPlayerStatus.Idle, () => playNext(interaction.guild.id, interaction.channel));
                    player.on('error', e => playNext(interaction.guild.id, interaction.channel));

                    await interaction.editReply(`▶️ Tocando agora **${musicas.length}** músicas da sua playlist!`);
                    playNext(interaction.guild.id, interaction.channel);
                } else {
                    serverQueue.queue.push(...musicas);
                    await interaction.editReply(`➕ Adicionadas **${musicas.length}** músicas na fila!`);
                    if (!serverQueue.playing) playNext(interaction.guild.id, interaction.channel);
                }
            } catch (error) { await interaction.editReply('❌ Erro ao buscar playlist.'); }
        }
    }

    // ==========================================
    // 2. BOTÕES
    // ==========================================
    if (interaction.isButton()) {
        
        // Criar Conta
        if (interaction.customId === 'btn_criar_conta') {
            const modal = new ModalBuilder().setCustomId('modal_criar_conta').setTitle('Criar Conta');
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('email').setLabel('E-mail').setStyle(TextInputStyle.Short).setRequired(true)),
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true))
            );
            await interaction.showModal(modal);
        }

        // Fazer Login
        if (interaction.customId === 'btn_logar') {
            const modal = new ModalBuilder().setCustomId('modal_logar').setTitle('Fazer Login');
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('email').setLabel('E-mail').setStyle(TextInputStyle.Short).setRequired(true)),
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('senha').setLabel('Senha').setStyle(TextInputStyle.Short).setRequired(true))
            );
            await interaction.showModal(modal);
        }

        // Importar Playlist
        if (interaction.customId.startsWith('btn_import_')) {
            const plataforma = interaction.customId.split('_')[2]; 
            const modalImport = new ModalBuilder().setCustomId(`modal_salvar_${plataforma}`).setTitle(`Importar do ${plataforma.toUpperCase()}`);
            
            const inputLink = new TextInputBuilder()
                .setCustomId('link_playlist')
                .setLabel('Insira o link da playlist')
                .setPlaceholder('Lembre-se: a playlist deve estar PÚBLICA!')
                .setStyle(TextInputStyle.Short)
                .setRequired(true);

            modalImport.addComponents(new ActionRowBuilder().addComponents(inputLink));
            await interaction.showModal(modalImport);
        }
    }

    // ==========================================
    // 3. CAIXINHAS (MODALS)
    // ==========================================
    if (interaction.isModalSubmit()) {
        
        // Criar Conta
        if (interaction.customId === 'modal_criar_conta') {
            const email = interaction.fields.getTextInputValue('email');
            const senha = interaction.fields.getTextInputValue('senha');
            await interaction.reply({ content: '⏳ Criando conta...', ephemeral: true });
            try {
                await createUserWithEmailAndPassword(auth, email, senha);
                await interaction.editReply(`✅ Conta **${email}** criada com sucesso! Use /logar para entrar.`);
            } catch (error) {
                await interaction.editReply(`❌ Erro ao criar conta. E-mail já usado ou senha muito curta (min. 6).`);
            }
        }

        // Fazer Login
        if (interaction.customId === 'modal_logar') {
            const email = interaction.fields.getTextInputValue('email');
            const senha = interaction.fields.getTextInputValue('senha');
            await interaction.reply({ content: '⏳ Validando...', ephemeral: true });
            try {
                // Checa no Firebase
                await signInWithEmailAndPassword(auth, email, senha);
                // Salva a "Sessão" no banco de dados
                await setDoc(doc(db, 'sessoes', interaction.user.id), { email: email, logado: true });
                await interaction.editReply(`✅ Logado com sucesso como **${email}**! Agora você pode usar playlists.`);
            } catch (error) {
                await interaction.editReply(`❌ Erro! E-mail ou senha incorretos.`);
            }
        }

        // Salvar Playlist Importada (A CORREÇÃO!)
        if (interaction.customId.startsWith('modal_salvar_')) {
            const linkDigitado = interaction.fields.getTextInputValue('link_playlist');
            await interaction.reply({ content: `⏳ Adicionando link ao banco de dados...`, ephemeral: true });

            try {
                const docRef = doc(db, 'playlists', interaction.user.id);
                const playlistDoc = await getDoc(docRef);
                
                // Resgata o array antigo (se a pessoa já tiver músicas) ou cria um vazio
                let arrayMusicas =
