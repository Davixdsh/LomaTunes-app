const { Client, GatewayIntentBits, REST, Routes, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus, NoSubscriberBehavior } = require('@discordjs/voice');
const http = require('http');
const playdl = require('play-dl');

// FFMPEG PARA O RENDER
const ffmpegPath = require('ffmpeg-static');
process.env.FFMPEG_PATH = ffmpegPath;

// MÓDULOS DO FIREBASE
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');
const { getAuth, createUserWithEmailAndPassword } = require('firebase/auth');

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

// SERVIDOR WEB
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('O bot de musica, contas e playlists esta online!');
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🌐 Servidor web rodando na porta ${PORT}`));

const TOKEN = process.env.TOKEN; 
const serverQueues = new Map();

const client = new Client({
    intents:[ GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages ]
});

// LISTA DE COMANDOS ATUALIZADA
const commands =[
    { name: 'entrar', description: 'Faz o bot entrar na call.' },
    { name: 'sair', description: 'Faz o bot sair da call e limpar a fila.' },
    { name: 'pular', description: 'Pula para a próxima música da fila.' },
    { name: 'criarconta', description: 'Cria uma conta com e-mail e senha no banco de dados.' },
    { name: 'importplaylist', description: 'Importa uma playlist usando link (YT, Spotify, Deezer, etc).' },
    {
        name: 'criarplaylist',
        description: 'Salva músicas na sua memória para tocar depois.',
        options:[
            { name: 'musica1', description: 'Nome ou link', type: 3, required: true },
            { name: 'musica2', description: 'Nome ou link', type: 3, required: false },
            { name: 'musica3', description: 'Nome ou link', type: 3, required: false }
        ]
    },
    { name: 'reproplaylist', description: 'O bot toca as músicas da sua playlist salva.' }
];

// FUNÇÃO PARA TOCAR MÚSICA
async function playNext(guildId, textChannel) {
    const serverQueue = serverQueues.get(guildId);
    if (!serverQueue || serverQueue.queue.length === 0) {
        if (serverQueue) serverQueue.playing = false;
        textChannel.send('⏹️ A playlist acabou!');
        return;
    }
    serverQueue.playing = true;
    const songName = serverQueue.queue.shift();

    try {
        textChannel.send(`⏳ Procurando por: **${songName}**...`);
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
        console.error(error);
        textChannel.send(`❌ Erro ao tentar tocar **${songName}**.\n\`Motivo: ${error.message}\``);
        playNext(guildId, textChannel); 
    }
}

// LIGAR O BOT E RECONECTAR CALLS
client.once('ready', async () => {
    console.log(`✅ Bot online! ${client.user.tag}`);
    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try { await rest.put(Routes.applicationCommands(client.user.id), { body: commands }); } catch (e) {}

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

// GERENCIADOR DE INTERAÇÕES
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

        if (interaction.commandName === 'criarplaylist') {
            const listaMusicas =[ interaction.options.getString('musica1'), interaction.options.getString('musica2'), interaction.options.getString('musica3') ].filter(m => m !== null);
            await setDoc(doc(db, 'playlists', interaction.user.id), { musicas: listaMusicas });
            await interaction.reply({ content: `✅ Playlist salva com **${listaMusicas.length}** música(s)!`, ephemeral: true });
        }

        if (interaction.commandName === 'pular') {
            const serverQueue = serverQueues.get(interaction.guild.id);
            if (!serverQueue || !serverQueue.playing) return interaction.reply({ content: '❌ Não tem música tocando!', ephemeral: true });
            serverQueue.player.stop(); 
            await interaction.reply('⏭️ Pulando para a próxima música...');
        }

        if (interaction.commandName === 'reproplaylist') {
            const connection = getVoiceConnection(interaction.guild.id);
            if (!connection) return interaction.reply({ content: '❌ Peça para eu `/entrar` primeiro!', ephemeral: true });
            await interaction.reply('🔍 Buscando suas músicas...');
            try {
                const playlistDoc = await getDoc(doc(db, 'playlists', interaction.user.id));
                if (!playlistDoc.exists()) return interaction.editReply('❌ Você não tem playlist.');
                const musicas = playlistDoc.data().musicas;

                let serverQueue = serverQueues.get(interaction.guild.id);
                if (!serverQueue) {
                    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
                    serverQueue = { player: player, queue:[...musicas], playing: false };
                    serverQueues.set(interaction.guild.id, serverQueue);
                    connection.subscribe(player);

                    player.on(AudioPlayerStatus.Idle, () => playNext(interaction.guild.id, interaction.channel));
                    player.on('error', e => playNext(interaction.guild.id, interaction.channel));

                    await interaction.editReply(`▶️ Começando a tocar **${musicas.length}** músicas/links!`);
                    playNext(interaction.guild.id, interaction.channel);
                } else {
                    serverQueue.queue.push(...musicas);
                    await interaction.editReply(`➕ Adicionadas **${musicas.length}** músicas na fila!`);
                    if (!serverQueue.playing) playNext(interaction.guild.id, interaction.channel);
                }
            } catch (error) { await interaction.editReply('❌ Erro ao buscar playlist.'); }
        }

        // --- COMANDO: /CRIARCONTA ---
        if (interaction.commandName === 'criarconta') {
            const botao = new ButtonBuilder().setCustomId('btn_abrir_formulario').setLabel('Confirmar / Abrir Formulário').setStyle(ButtonStyle.Success);
            const linha = new ActionRowBuilder().addComponents(botao);
            await interaction.reply({ content: 'Clique no botão verde abaixo para inserir seu E-mail e Senha.', components: [linha], ephemeral: true });
        }

        // --- NOVO COMANDO: /IMPORTPLAYLIST ---
        if (interaction.commandName === 'importplaylist') {
            // Criando os 4 botões com as cores mais próximas e emojis para identificar
            const btnYT = new ButtonBuilder().setCustomId('btn_import_youtube').setLabel('YouTube').setEmoji('🔴').setStyle(ButtonStyle.Danger); // Vermelho
            const btnSpot = new ButtonBuilder().setCustomId('btn_import_spotify').setLabel('Spotify').setEmoji('🟢').setStyle(ButtonStyle.Success); // Verde
            const btnDeez = new ButtonBuilder().setCustomId('btn_import_deezer').setLabel('Deezer').setEmoji('🟣').setStyle(ButtonStyle.Primary); // Blurple (Roxo do Discord)
            const btnSC = new ButtonBuilder().setCustomId('btn_import_soundcloud').setLabel('SoundCloud').setEmoji('🟠').setStyle(ButtonStyle.Secondary); // Cinza

            const linhaBotoes = new ActionRowBuilder().addComponents(btnYT, btnSpot, btnDeez, btnSC);

            await interaction.reply({
                content: '🎧 **De onde importar a Playlist?**\n*Escolha a plataforma clicando em um dos botões abaixo:*',
                components: [linhaBotoes],
                ephemeral: true
            });
        }
    }

    // ==========================================
    // 2. SE O USUÁRIO CLICAR NOS BOTÕES
    // ==========================================
    if (interaction.isButton()) {
        
        // Botão do formulário de criar conta
        if (interaction.customId === 'btn_abrir_formulario') {
            const modal = new ModalBuilder().setCustomId('modal_criar_conta').setTitle('Criar sua Conta');
            const inputEmail = new TextInputBuilder().setCustomId('campo_email').setLabel('Qual é o seu e-mail?').setStyle(TextInputStyle.Short).setRequired(true);
            const inputSenha = new TextInputBuilder().setCustomId('campo_senha').setLabel('Qual será a sua senha?').setStyle(TextInputStyle.Short).setRequired(true);
            modal.addComponents(new ActionRowBuilder().addComponents(inputEmail), new ActionRowBuilder().addComponents(inputSenha));
            await interaction.showModal(modal);
        }

        // Botoes do ImportPlaylist (verifica se o ID começa com "btn_import_")
        if (interaction.customId.startsWith('btn_import_')) {
            const plataforma = interaction.customId.split('_')[2]; // Extrai se é youtube, spotify, etc.
            
            // Cria a "Caixinha"
            const modalImport = new ModalBuilder()
                .setCustomId(`modal_salvar_playlist_${plataforma}`)
                .setTitle(`Importar Playlist do ${plataforma.toUpperCase()}`);

            const inputLink = new TextInputBuilder()
                .setCustomId('campo_link_playlist')
                .setLabel('Insira o link da playlist')
                .setPlaceholder('Lembre-se: deve estar pública ou não listada!') // O aviso fica de fundo na caixinha
                .setStyle(TextInputStyle.Short) // Campo de uma linha só
                .setRequired(true);

            modalImport.addComponents(new ActionRowBuilder().addComponents(inputLink));

            // Mostra a caixinha
            await interaction.showModal(modalImport);
        }
    }

    // ==========================================
    // 3. SE O USUÁRIO ENVIAR AS CAIXINHAS (MODALS)
    // ==========================================
    if (interaction.isModalSubmit()) {
        
        // Modais do Criar Conta
        if (interaction.customId === 'modal_criar_conta') {
            const emailDigitado = interaction.fields.getTextInputValue('campo_email');
            const senhaDigitada = interaction.fields.getTextInputValue('campo_senha');
            await interaction.reply({ content: '⏳ Enviando seus dados para o Firebase...', ephemeral: true });

            try {
                const contaCriada = await createUserWithEmailAndPassword(auth, emailDigitado, senhaDigitada);
                await interaction.editReply(`✅ Conta criada com SUCESSO!\nSeu e-mail **${contaCriada.user.email}** foi salvo.`);
            } catch (error) {
                let msgErro = '❌ Ocorreu um erro ao criar a conta.';
                if (error.code === 'auth/email-already-in-use') msgErro = '❌ Este e-mail já está em uso!';
                if (error.code === 'auth/weak-password') msgErro = '❌ Sua senha é muito fraca (mínimo 6 caracteres).';
                await interaction.editReply(`${msgErro}\n\`Erro: ${error.message}\``);
            }
        }

        // Modais do Import Playlist
        if (interaction.customId.startsWith('modal_salvar_playlist_')) {
            const plataforma = interaction.customId.split('_')[3];
            const linkDigitado = interaction.fields.getTextInputValue('campo_link_playlist');

            await interaction.reply({ content: `⏳ Salvando seu link do **${plataforma.toUpperCase()}** no banco de dados...`, ephemeral: true });

            try {
                // Lê a playlist atual do banco (se existir) para não apagar o que a pessoa já tem
                const docRef = doc(db, 'playlists', interaction.user.id);
                const playlistDoc = await getDoc(docRef);
                
                let arrayMusicas =[];
                if (playlistDoc.exists()) {
                    arrayMusicas = playlistDoc.data().musicas ||
