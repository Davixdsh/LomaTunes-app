const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus, NoSubscriberBehavior } = require('@discordjs/voice');
const http = require('http');
const playdl = require('play-dl'); // Nova biblioteca de música

// Módulos do Firebase
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');

// =========================================================
// 1. CONFIGURAÇÃO DO FIREBASE
// =========================================================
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

// =========================================================
// 2. MINI-SERVIDOR PARA O RENDER
// =========================================================
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('O bot de musica esta online!');
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🌐 Servidor web rodando na porta ${PORT}`));

// =========================================================
// 3. VARIÁVEIS DO BOT E FILA DE MÚSICAS
// =========================================================
const TOKEN = process.env.TOKEN; 
const serverQueues = new Map(); // Guarda a fila de músicas de cada servidor

const client = new Client({
    intents:[
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

const commands =[
    { name: 'entrar', description: 'Faz o bot entrar na call.' },
    { name: 'sair', description: 'Faz o bot sair da call e limpar a fila.' },
    { name: 'pular', description: 'Pula para a próxima música da fila.' },
    {
        name: 'criarplaylist',
        description: 'Salva músicas na sua memória para tocar depois.',
        options:[
            { name: 'musica1', description: 'Nome ou link do YouTube', type: 3, required: true },
            { name: 'musica2', description: 'Nome ou link do YouTube', type: 3, required: false },
            { name: 'musica3', description: 'Nome ou link do YouTube', type: 3, required: false },
            { name: 'musica4', description: 'Nome ou link do YouTube', type: 3, required: false },
            { name: 'musica5', description: 'Nome ou link do YouTube', type: 3, required: false }
        ]
    },
    { name: 'reproplaylist', description: 'O bot toca todas as músicas da sua playlist salva.' }
];

// =========================================================
// 4. FUNÇÃO PARA TOCAR A PRÓXIMA MÚSICA DA FILA
// =========================================================
async function playNext(guildId, textChannel) {
    const serverQueue = serverQueues.get(guildId);
    
    if (!serverQueue || serverQueue.queue.length === 0) {
        if (serverQueue) serverQueue.playing = false;
        textChannel.send('⏹️ A playlist acabou! Estou aguardando mais músicas.');
        return;
    }

    serverQueue.playing = true;
    const songName = serverQueue.queue.shift(); // Pega a primeira música da fila

    try {
        // Pesquisa no YouTube
        const searchResults = await playdl.search(songName, { limit: 1 });
        if (!searchResults || searchResults.length === 0) {
            textChannel.send(`❌ Não encontrei no YouTube: **${songName}**`);
            return playNext(guildId, textChannel); // Pula pro próximo se não achar
        }

        const video = searchResults[0];
        
        // Extrai o áudio
        const stream = await playdl.stream(video.url);
        const resource = createAudioResource(stream.stream, { inputType: stream.type });

        // Toca o áudio
        serverQueue.player.play(resource);
        textChannel.send(`▶️ Tocando agora: **${video.title}**`);

    } catch (error) {
        console.error(error);
        textChannel.send(`❌ Ocorreu um erro ao tentar tocar: **${songName}**`);
        playNext(guildId, textChannel); // Pula em caso de erro
    }
}

// =========================================================
// 5. EVENTOS DO BOT
// =========================================================
client.once('ready', async () => {
    console.log(`✅ Bot online! Logado como ${client.user.tag}`);

    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('✅ Comandos registrados!');
    } catch (error) {
        console.error('❌ Erro ao registrar comandos:', error);
    }

    // Reconectar nas calls salvas no Firebase
    console.log('⏳ Verificando memória do Firebase...');
    try {
        const snapshot = await getDocs(collection(db, 'voiceChannels'));
        snapshot.forEach(async (document) => {
            const data = document.data();
            const guild = client.guilds.cache.get(data.guildId);
            if (guild) {
                const channel = guild.channels.cache.get(data.channelId);
                if (channel) {
                    joinVoiceChannel({
                        channelId: channel.id,
                        guildId: guild.id,
                        adapterCreator: guild.voiceAdapterCreator,
                    });
                }
            }
        });
    } catch (error) {}
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    // ----- COMANDO /ENTRAR -----
    if (interaction.commandName === 'entrar') {
        const voiceChannel = interaction.member.voice.channel;
        if (!voiceChannel) return interaction.reply({ content: '❌ Entre em uma call primeiro!', ephemeral: true });

        joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: voiceChannel.guild.id,
            adapterCreator: voiceChannel.guild.voiceAdapterCreator,
        });

        await setDoc(doc(db, 'voiceChannels', voiceChannel.guild.id), {
            guildId: voiceChannel.guild.id,
            channelId: voiceChannel.id
        });

        await interaction.reply(`🎤 Entrei na call **${voiceChannel.name}**!`);
    }

    // ----- COMANDO /SAIR -----
    if (interaction.commandName === 'sair') {
        const connection = getVoiceConnection(interaction.guild.id);
        if (connection) connection.destroy();
        
        serverQueues.delete(interaction.guild.id); // Limpa a fila
        await deleteDoc(doc(db, 'voiceChannels', interaction.guild.id));
        await interaction.reply('👋 Saí da call e limpei a fila de músicas!');
    }

    // ----- COMANDO /CRIARPLAYLIST -----
    if (interaction.commandName === 'criarplaylist') {
        const listaMusicas =[
            interaction.options.getString('musica1'),
            interaction.options.getString('musica2'),
            interaction.options.getString('musica3'),
            interaction.options.getString('musica4'),
            interaction.options.getString('musica5')
        ].filter(musica => musica !== null);

        await setDoc(doc(db, 'playlists', interaction.user.id), { musicas: listaMusicas });
        await interaction.reply({ content: `✅ Playlist criada com **${listaMusicas.length}** música(s)! Use \`/reproplaylist\`.`, ephemeral: true });
    }

    // ----- COMANDO /PULAR -----
    if (interaction.commandName === 'pular') {
        const serverQueue = serverQueues.get(interaction.guild.id);
        if (!serverQueue || !serverQueue.playing) {
            return interaction.reply({ content: '❌ Não tem nenhuma música tocando para pular!', ephemeral: true });
        }
        
        serverQueue.player.stop(); // Parar o player aciona o playNext automaticamente
        await interaction.reply('⏭️ Música pulada!');
    }

    // ----- COMANDO /REPROPLAYLIST -----
    if (interaction.commandName === 'reproplaylist') {
        const connection = getVoiceConnection(interaction.guild.id);
        if (!connection) return interaction.reply({ content: '❌ Peça para eu `/entrar` na call primeiro!', ephemeral: true });

        // Responde rápido para o Discord não dar erro de tempo limite
        await interaction.reply('🔍 Buscando sua playlist no banco de dados...');

        try {
            const playlistDoc = await getDoc(doc(db, 'playlists', interaction.user.id));
            if (!playlistDoc.exists()) {
                return interaction.editReply('❌ Você ainda não criou uma playlist com `/criarplaylist`!');
            }

            const musicas = playlistDoc.data().musicas;

            // Criação do sistema de fila para o servidor atual
            let serverQueue = serverQueues.get(interaction.guild.id);
            if (!serverQueue) {
                const player = createAudioPlayer({
                    behaviors: { noSubscriber: NoSubscriberBehavior.Play }
                });

                serverQueue = {
                    player: player,
                    queue:
