const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');
const http = require('http');

// 1. MINI-SERVIDOR PARA ENGANAR O RENDER
// Isso impede que o Render desligue o bot achando que ele travou
const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('O bot esta online!');
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🌐 Servidor web rodando na porta ${PORT}`));

// 2. CÓDIGO DO BOT
// No Render, vamos esconder o Token por segurança usando Váriaveis de Ambiente
const TOKEN = process.env.TOKEN; 

const client = new Client({
    intents:[
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates
    ]
});

const commands =[
    {
        name: 'entrar',
        description: 'Faz o bot entrar no canal de voz que você está.',
    }
];

client.once('ready', async () => {
    console.log(`✅ Bot online! Logado como ${client.user.tag}`);
    const rest = new REST({ version: '10' }).setToken(TOKEN);
    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commands }
        );
        console.log('✅ Comando /entrar registrado com sucesso!');
    } catch (error) {
        console.error('❌ Erro ao registrar comandos:', error);
    }
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === 'entrar') {
        const member = interaction.member;
        const voiceChannel = member.voice.channel;

        if (!voiceChannel) {
            return interaction.reply({ content: '❌ Você precisa estar em um canal de voz para eu entrar!', ephemeral: true });
        }

        try {
            joinVoiceChannel({
                channelId: voiceChannel.id,
                guildId: voiceChannel.guild.id,
                adapterCreator: voiceChannel.guild.voiceAdapterCreator,
            });
            await interaction.reply(`🎤 Entrei no canal de voz **${voiceChannel.name}**!`);
        } catch (error) {
            console.error(error);
            await interaction.reply({ content: '❌ Erro ao entrar no canal de voz.', ephemeral: true });
        }
    }
});

if (!TOKEN) {
    console.error('❌ Faltou configurar o TOKEN nas variáveis de ambiente!');
} else {
    client.login(TOKEN);
}
