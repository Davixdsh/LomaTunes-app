const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel, getVoiceConnection } = require('@discordjs/voice');
const http = require('http');

// Módulos do Firebase
const { initializeApp } = require('firebase/app');
const { getFirestore, doc, setDoc, deleteDoc, getDocs, collection } = require('firebase/firestore');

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
const db = getFirestore(app); // Usaremos o Firestore Database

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
// 3. CÓDIGO PRINCIPAL DO BOT
// =========================================================
const TOKEN = process.env.TOKEN; 

const client = new Client({
    intents:[
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

const commands =[
    { name: 'entrar', description: 'Faz o bot entrar no canal de voz e salvar na memória.' },
    { name: 'sair', description: 'Faz o bot sair da call e esquecer da memória.' }
];

// Quando o bot ligar (ou o Render reiniciar ele)
client.once('ready', async () => {
    console.log(`✅ Bot online! Logado como ${client.user.tag}`);

    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try {
        await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('✅ Comandos /entrar e /sair registrados com sucesso!');
    } catch (error) {
        console.error('❌ Erro ao registrar comandos:', error);
    }

    // =====================================================
    // LÓGICA DE MEMÓRIA: Reconectar sozinho lendo o Firebase
    // =====================================================
    console.log('⏳ Lendo a memória do Firebase...');
    try {
        const snapshot = await getDocs(collection(db, 'voiceChannels'));
        snapshot.forEach(async (document) => {
            const data = document.data();
            const guild = client.guilds.cache.get(data.guildId);

            if (guild) {
                const channel = guild.channels.cache.get(data.channelId);
                if (channel) {
                    // Reconecta na call
                    joinVoiceChannel({
                        channelId: channel.id,
                        guildId: guild.id,
                        adapterCreator: guild.voiceAdapterCreator,
                    });
                    console.log(`🎤 Reconectado automaticamente ao canal: ${channel.name} (${guild.name})`);
                }
            }
        });
    } catch (error) {
        console.error('❌ Erro ao ler o Firebase:', error);
    }
});

// Quando o usuário usar um comando
client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    // COMANDO /ENTRAR
    if (interaction.commandName === 'entrar') {
        const member = interaction.member;
        const voiceChannel = member.voice.channel;

        if (!voiceChannel) {
            return interaction.reply({ content: '❌ Você precisa estar em um canal de voz!', ephemeral: true });
        }

        try {
            // Entra na call
            joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: voiceChannel.guild.id,
                adapterCreator: voiceChannel.guild.voiceAdapterCreator,
            });

            // SALVA A INFORMAÇÃO NO FIREBASE
            await setDoc(doc(db, 'voiceChannels', voiceChannel.guild.id), {
                guildId: voiceChannel.guild.id,
                channelId: voiceChannel.id,
                channelName: voiceChannel.name
            });

            await interaction.reply(`🎤 Entrei em **${voiceChannel.name}** e **salvei na memória**! Se eu reiniciar, voltarei pra cá sozinho.`);
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao tentar entrar ou salvar na memória.', ephemeral: true });
        }
    }

    // COMANDO /SAIR
    if (interaction.commandName === 'sair') {
        const connection = getVoiceConnection(interaction.guild.id);

        try {
            if (connection) {
                connection.destroy(); // Faz ele sair
            }

            // APAGA A INFORMAÇÃO DO FIREBASE
            await deleteDoc(doc(db, 'voiceChannels', interaction.guild.id));

            await interaction.reply('👋 Saí da call e **apaguei da minha memória**!');
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao tentar sair ou apagar da memória.', ephemeral: true });
        }
    }
});

if (!TOKEN) {
    console.error('❌ Faltou configurar o TOKEN nas variáveis de ambiente!');
} else {
    client.login(TOKEN);
}
