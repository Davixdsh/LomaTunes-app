const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection, createAudioPlayer, createAudioResource, AudioPlayerStatus, NoSubscriberBehavior } = require('@discordjs/voice');
const http = require('http');
const playdl = require('play-dl');

// =========================================================
// CORREÇÃO DO FFMPEG PARA O RENDER
// Isso obriga o sistema a reconhecer o conversor de áudio
// =========================================================
const ffmpegPath = require('ffmpeg-static');
process.env.FFMPEG_PATH = ffmpegPath;

// =========================================================
// MÓDULOS DO FIREBASE
// =========================================================
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');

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
// SERVIDOR WEB (PARA O RENDER) E VARIÁVEIS
// =========================================================
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('O bot de musica esta online!');
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🌐 Servidor rodando na porta ${PORT}`));

const TOKEN = process.env.TOKEN; 
const serverQueues = new Map(); // Guarda a fila de músicas

const client = new Client({
    intents:[
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages
    ]
});

// =========================================================
// LISTA DE COMANDOS
// =========================================================
const commands =[
    { name: 'entrar', description: 'Faz o bot entrar na call.' },
    { name: 'sair', description: 'Faz o bot sair da call e limpar a fila.' },
    { name: 'pular', description: 'Pula para a próxima música da fila.' },
    {
        name: 'criarplaylist',
        description: 'Salva músicas na sua memória para tocar depois.',
        options:[
            { name: 'musica1', description: 'Nome da música (evite links do YouTube)', type: 3, required: true },
            { name: 'musica2', description: 'Nome da música', type: 3, required: false },
            { name: 'musica3', description: 'Nome da música', type: 3, required: false },
            { name: 'musica4', description: 'Nome da música', type: 3, required: false },
            { name: 'musica5', description: 'Nome da música', type: 3, required: false }
        ]
    },
    { name: 'reproplaylist', description: 'O bot toca as músicas da sua playlist salva.' }
];

// =========================================================
// FUNÇÃO QUE TOCA A MÚSICA (SISTEMA DE FILA)
// =========================================================
async function playNext(guildId, textChannel) {
    const serverQueue = serverQueues.get(guildId);
    
    if (!serverQueue || serverQueue.queue.length === 0) {
        if (serverQueue) serverQueue.playing = false;
        textChannel.send('⏹️ A playlist acabou! Mande mais músicas.');
        return;
    }

    serverQueue.playing = true;
    const songName = serverQueue.queue.shift(); // Pega a primeira música da fila

    try {
        textChannel.send(`⏳ Procurando por: **${songName}**...`);

        // Pesquisa no SoundCloud
        const searchResults = await playdl.search(songName, { 
            limit: 1, 
            source: { soundcloud: 'tracks' } 
        });

        if (!searchResults || searchResults.length === 0) {
            textChannel.send(`❌ Não achei a música: **${songName}**`);
            return playNext(guildId, textChannel); 
        }

        const video = searchResults[0];
        
        // Extrai o áudio usando a URL do SoundCloud
        const stream = await playdl.stream(video.url);
        const resource = createAudioResource(stream.stream, { inputType: stream.type });

        serverQueue.player.play(resource);
        textChannel.send(`▶️ Tocando agora: **${video.name || video.title}**`);

    } catch (error) {
        console.error("ERRO COMPLETO:", error);
        
        // AGORA O BOT VAI MOSTRAR NO CHAT EXATAMENTE O QUE DEU ERRADO!
        textChannel.send(`❌ Ocorreu um erro técnico ao tocar **${songName}**.\n\`Motivo: ${error.message}\``);
        
        playNext(guildId, textChannel); 
    }
}

// =========================================================
// EVENTOS DO BOT
// =========================================================
client.once('ready', async () => {
    console.log(`✅ Bot online e logado como ${client.user.tag}`);
    
    // Configura a chave do SoundCloud
    try {
        const clientID = await playdl.getFreeClientID();
        if (clientID) {
            await playdl.setToken({
                soundcloud: { client_id: clientID }
            });
            console.log('✅ Chave de acesso do SoundCloud configurada!');
        } else {
            console.log('⚠️ Aviso: Chave do SoundCloud não retornou nada.');
        }
    } catch (err) {
        console.error('❌ Erro ao obter chave do SoundCloud:', err.message);
    }

    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
    } catch (error) {
        console.error('❌ Erro ao registrar comandos:', error);
    }

    // Reconectar usando a memória do Firebase
    try {
        const snapshot = await getDocs(collection(db, 'voiceChannels'));
        snapshot.forEach((document) => {
            const data = document.data();
            const guild = client.guilds.cache.get(data.guildId);
            if (guild) {
                const channel = guild.channels.cache.get(data.channelId);
                if (channel) {
                    joinVoiceChannel({ channelId: channel.id, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator });
                }
            }
        });
    } catch (error) {}
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    // ----- COMANDO ENTRAR -----
    if (interaction.commandName === 'entrar') {
        const voiceChannel = interaction.member.voice.channel;
        if (!voiceChannel) return interaction.reply({ content: '❌ Você precisa estar em um canal de voz!', ephemeral: true });

        joinVoiceChannel({ channelId: voiceChannel.id, guildId: voiceChannel.guild.id, adapterCreator: voiceChannel.guild.voiceAdapterCreator });
        await setDoc(doc(db, 'voiceChannels', voiceChannel.guild.id), { guildId: voiceChannel.guild.id, channelId: voiceChannel.id });
        await interaction.reply(`🎤 Entrei em **${voiceChannel.name}**!`);
    }

    // ----- COMANDO SAIR -----
    if (interaction.commandName === 'sair') {
        const connection = getVoiceConnection(interaction.guild.id);
        if (connection) connection.destroy();
        
        serverQueues.delete(interaction.guild.id);
        await deleteDoc(doc(db, 'voiceChannels', interaction.guild.id));
        await interaction.reply('👋 Saí da call e limpei a fila de músicas!');
    }

    // ----- COMANDO CRIAR PLAYLIST -----
    if (interaction.commandName === 'criarplaylist') {
        const listaMusicas =[
            interaction.options.getString('musica1'),
            interaction.options.getString('musica2'),
            interaction.options.getString('musica3'),
            interaction.options.getString('musica4'),
            interaction.options.getString('musica5')
        ].filter(musica => musica !== null);

        await setDoc(doc(db, 'playlists', interaction.user.id), { musicas: listaMusicas });
        await interaction.reply({ content: `✅ Playlist salva com **${listaMusicas.length}** música(s)!`, ephemeral: true });
    }

    // ----- COMANDO PULAR -----
    if (interaction.commandName === 'pular') {
        const serverQueue = serverQueues.get(interaction.guild.id);
        if (!serverQueue || !serverQueue.playing) {
            return interaction.reply({ content: '❌ Não tem nenhuma música tocando para eu pular!', ephemeral: true });
        }
        
        serverQueue.player.stop(); // Ao parar, ele ativa o AudioPlayerStatus.Idle e toca a próxima
        await interaction.reply('⏭️ Pulando para a próxima música...');
    }

    // ----- COMANDO REPROPLAYLIST -----
    if (interaction.commandName === 'reproplaylist') {
        const connection = getVoiceConnection(interaction.guild.id);
        if (!connection) return interaction.reply({ content: '❌ Peça para eu `/entrar` primeiro!', ephemeral: true });

        await interaction.reply('🔍 Buscando e preparando suas músicas...');

        try {
            const playlistDoc = await getDoc(doc(db, 'playlists', interaction.user.id));
            if (!playlistDoc.exists()) {
                return interaction.editReply('❌ Você ainda não criou uma playlist! Use `/criarplaylist`.');
            }

            const musicas = playlistDoc.data().musicas;

            // Criar a fila para este servidor, se não existir
            let serverQueue = serverQueues.get(interaction.guild.id);
            if (!serverQueue) {
                const player = createAudioPlayer({
                    behaviors: { noSubscriber: NoSubscriberBehavior.Play }
                });

                serverQueue = {
                    player: player,
                    queue: [...musicas], // Adiciona as músicas na fila
                    playing: false
                };

                serverQueues.set(interaction.guild.id, serverQueue);
                connection.subscribe(player);

                // Quando a música acabar, toca a próxima
                player.on(AudioPlayerStatus.Idle, () => {
                    playNext(interaction.guild.id, interaction.channel);
                });

                // Caso o player de áudio sofra um erro interno
                player.on('error', error => {
                    console.error('Erro no Player de Áudio:', error.message);
                    playNext(interaction.guild.id, interaction.channel);
                });

                await interaction.editReply(`▶️ Adicionei **${musicas.length}** músicas na fila e vou começar a tocar!`);
                playNext(interaction.guild.id, interaction.channel); // Toca a primeira

            } else {
                // Adiciona à fila se já estiver tocando
                serverQueue.queue.push(...musicas);
                await interaction.editReply(`➕ Adicionei **${musicas.length}** músicas na fila existente!`);
                
                if (!serverQueue.playing) {
                    playNext(interaction.guild.id, interaction.channel);
                }
            }

        } catch (error) {
            console.error(error);
            await interaction.editReply('❌ Ocorreu um erro ao buscar sua playlist no banco de dados.');
        }
    }
});

// =========================================================
// LIGAR O BOT
// =========================================================
if (!TOKEN) {
    console.error('❌ Faltou configurar o TOKEN nas variáveis de ambiente!');
} else {
    client.login(TOKEN);
}
