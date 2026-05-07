const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection } = require('@discordjs/voice');
const http = require('http');

// Módulos do Firebase (Adicionado 'getDoc' para ler a playlist)
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, getDoc, collection } = require('firebase/firestore');

// =========================================================
// 1. CONFIGURAÇÃO DO FIREBASE (Banco de Dados)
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
// 2. MINI-SERVIDOR PARA O RENDER NÃO DESLIGAR O BOT
// =========================================================
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('O bot esta online e conectado ao Firebase!');
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🌐 Servidor web rodando na porta ${PORT}`));

// =========================================================
// 3. CÓDIGO PRINCIPAL DO BOT E COMANDOS
// =========================================================
const TOKEN = process.env.TOKEN; 

const client = new Client({
    intents:[
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

// Definição de todos os comandos
const commands =[
    { 
        name: 'entrar', 
        description: 'Faz o bot entrar no canal de voz e salvar na memória.' 
    },
    { 
        name: 'sair', 
        description: 'Faz o bot sair da call e esquecer da memória.' 
    },
    {
        name: 'criarplaylist',
        description: 'Salva músicas na sua memória para tocar depois.',
        options:[
            { name: 'musica1', description: 'Nome ou link da 1ª música', type: 3, required: true },
            { name: 'musica2', description: 'Nome ou link da 2ª música', type: 3, required: false },
            { name: 'musica3', description: 'Nome ou link da 3ª música', type: 3, required: false },
            { name: 'musica4', description: 'Nome ou link da 4ª música', type: 3, required: false },
            { name: 'musica5', description: 'Nome ou link da 5ª música', type: 3, required: false }
        ]
    },
    {
        name: 'reproplaylist',
        description: 'O bot digita m!play com as músicas da sua playlist se estiver na call.'
    }
];

// Quando o bot ligar
client.once('ready', async () => {
    console.log(`✅ Bot online! Logado como ${client.user.tag}`);

    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('✅ Todos os comandos registrados com sucesso!');
    } catch (error) {
        console.error('❌ Erro ao registrar comandos:', error);
    }

    // MEMÓRIA DA CALL: Reconectar sozinho
    console.log('⏳ Lendo a memória do Firebase (Calls ativas)...');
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
                    console.log(`🎤 Reconectado automaticamente ao canal: ${channel.name}`);
                }
            }
        });
    } catch (error) {
        console.error('❌ Erro ao ler chamadas no Firebase:', error);
    }
});

// Quando o usuário usar um comando
client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    // =====================================================
    // COMANDO /ENTRAR
    // =====================================================
    if (interaction.commandName === 'entrar') {
        const voiceChannel = interaction.member.voice.channel;

        if (!voiceChannel) {
            return interaction.reply({ content: '❌ Você precisa estar em um canal de voz!', ephemeral: true });
        }

        try {
            joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: voiceChannel.guild.id,
                adapterCreator: voiceChannel.guild.voiceAdapterCreator,
            });

            await setDoc(doc(db, 'voiceChannels', voiceChannel.guild.id), {
                guildId: voiceChannel.guild.id,
                channelId: voiceChannel.id,
                channelName: voiceChannel.name
            });

            await interaction.reply(`🎤 Entrei em **${voiceChannel.name}** e salvei na memória!`);
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao tentar entrar ou salvar na memória.', ephemeral: true });
        }
    }

    // =====================================================
    // COMANDO /SAIR
    // =====================================================
    if (interaction.commandName === 'sair') {
        const connection = getVoiceConnection(interaction.guild.id);
        try {
            if (connection) connection.destroy();
            await deleteDoc(doc(db, 'voiceChannels', interaction.guild.id));
            await interaction.reply('👋 Saí da call e apaguei da minha memória!');
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao tentar sair ou apagar da memória.', ephemeral: true });
        }
    }

    // =====================================================
    // COMANDO /CRIARPLAYLIST
    // =====================================================
    if (interaction.commandName === 'criarplaylist') {
        // Pega as músicas que o usuário digitou nas opções
        const m1 = interaction.options.getString('musica1');
        const m2 = interaction.options.getString('musica2');
        const m3 = interaction.options.getString('musica3');
        const m4 = interaction.options.getString('musica4');
        const m5 = interaction.options.getString('musica5');

        // Cria uma lista só com as opções que o usuário preencheu (ignora as vazias)
        const listaMusicas = [m1, m2, m3, m4, m5].filter(musica => musica !== null);

        try {
            // Salva a playlist no banco de dados. O ID do documento é o ID do usuário (cada um tem a sua)
            await setDoc(doc(db, 'playlists', interaction.user.id), {
                dono: interaction.user.username,
                musicas: listaMusicas
            });

            await interaction.reply({ 
                content: `✅ Playlist criada com sucesso no banco de dados! Você adicionou **${listaMusicas.length}** música(s).\n\nPara reproduzi-las, use o comando \`/reproplaylist\`.`, 
                ephemeral: true 
            });
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao salvar sua playlist no banco de dados.', ephemeral: true });
        }
    }

    // =====================================================
    // COMANDO /REPROPLAYLIST
    // =====================================================
    if (interaction.commandName === 'reproplaylist') {
        // Verifica se o bot está em alguma call no servidor atual
        const connection = getVoiceConnection(interaction.guild.id);
        if (!connection) {
            return interaction.reply({ content: '❌ Eu preciso estar em um canal de voz! Peça para eu `/entrar` primeiro.', ephemeral: true });
        }

        try {
            // Busca a playlist exclusiva desse usuário no Firebase
            const playlistDoc = await getDoc(doc(db, 'playlists', interaction.user.id));
            
            if (!playlistDoc.exists()) {
                return interaction.reply({ content: '❌ Você ainda não tem uma playlist salva. Use `/criarplaylist` primeiro!', ephemeral: true });
            }

            const musicas = playlistDoc.data().musicas;

            // Envia uma mensagem inicial confirmando a ação
            await interaction.reply(`▶️ O bot verificou que está na call. Começando a reproduzir a playlist de **${interaction.user.username}**...`);

            // Loop: o bot envia "m!play música" no chat para cada música salva
            for (let i = 0; i < musicas.length; i++) {
                await interaction.channel.send(`m!play ${musicas[i]}`);
                
                // Dá uma pausa de 1 segundo entre cada envio para não ser bloqueado por Spam
                await new Promise(resolve => setTimeout(resolve, 1000));
            }

        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Ocorreu um erro ao buscar sua playlist no banco de dados.', ephemeral: true });
        }
    }
});

if (!TOKEN) {
    console.error('❌ Faltou configurar o TOKEN nas variáveis de ambiente!');
} else {
    client.login(TOKEN);
}
