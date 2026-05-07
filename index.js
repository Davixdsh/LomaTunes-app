const { Client, GatewayIntentBits, REST, Routes } = require('discord.js');
const { joinVoiceChannel } = require('@discordjs/voice');

const TOKEN = 'MTUwMTgyOTMxMzQ1NDkzNjA5NA.G0s9P4.SnVXKSnDnq_PelxoBdjnN5OOrVVaf3tcWg9poE';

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
            return interaction.reply({ content: '❌ Você precisa estar em um canal de voz para eu poder entrar!', ephemeral: true });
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

client.login(TOKEN);
