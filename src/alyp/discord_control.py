import asyncio
import os
from datetime import datetime, timezone
from io import BytesIO

from .bot_startup import COMMAND_ERRORS, BotConnectionError, command_error, startup_pending
from .session_alerts import configured_alerts

STARTUP_REPORT_TIMEOUT = 60


async def notify_session(client, owner, alerts, report):
    import discord
    from aiohttp import ClientError

    user = None
    while True:
        await client.wait_until_ready()
        pending = await asyncio.to_thread(alerts.pending)
        delay = 2
        if pending:
            try:
                async with asyncio.timeout(12):
                    if user is None:
                        user = client.get_user(owner) or await client.fetch_user(owner)
                    attachments = {"file": discord.File(BytesIO(pending[2]), filename="alyp.jpg")} if len(pending) == 3 else {}
                    await user.send(pending[1], allowed_mentions=discord.AllowedMentions.none(), **attachments)
            except (discord.Forbidden, discord.NotFound):
                report(
                    "Session alerts stopped. Allow direct messages from the bot, then reconnect it."
                )
                return
            except (discord.HTTPException, ClientError, OSError):
                report("Session alert delivery failed. Retrying.")
                delay = 15
            else:
                alerts.cursor = pending[0]
                report("")
        await asyncio.sleep(delay)


def serve(control, config=None, stop=None, ready=lambda: None):
    import discord
    from discord import app_commands

    owner = int(config["owner"] if config else os.environ["ALYP_DISCORD_USER"])
    guild = discord.Object(
        id=int(config["guild"] if config else os.environ["ALYP_DISCORD_GUILD"])
    )
    token = config["token"] if config else os.environ["ALYP_DISCORD_TOKEN"]

    class Commands(app_commands.CommandTree):
        async def interaction_check(self, interaction):
            if interaction.user.id == owner and interaction.guild_id == guild.id:
                return True
            await interaction.response.send_message("Access denied.", ephemeral=True)
            return False

    class Client(discord.Client):
        async def setup_hook(self):
            await tree.sync(guild=guild)

        async def on_ready(self):
            ready()

        async def on_resumed(self):
            ready()

        async def on_disconnect(self):
            if config and "reconnecting" in config:
                config["reconnecting"]()

    client = Client(intents=discord.Intents.none())
    tree = Commands(client)

    @tree.command(name="alyp", description="Control the local session", guild=guild)
    @app_commands.describe(
        brawler="Name of the brawler selected in the lobby (confirm only)",
        page="Queue page to display (starts at 1)",
    )
    @app_commands.choices(
        action=[
            app_commands.Choice(name=name, value=name)
            for name in (
                "start",
                "pause",
                "resume",
                "stop",
                "status",
                "image",
                "queue",
                "confirm",
                "restart",
            )
        ]
    )
    async def command(interaction: discord.Interaction, action: str, brawler: str = "", page: int = 1):
        await interaction.response.defer(ephemeral=True)
        try:
            if action == "image":
                data = await asyncio.to_thread(control.snapshot)
                if data:
                    await interaction.followup.send(
                        file=discord.File(BytesIO(data), filename="alyp.jpg"),
                        ephemeral=True,
                    )
                    return
                message = "No image available"
            elif action == "queue":
                message = await asyncio.to_thread(control.bot_text, page)
            elif action == "confirm":
                await asyncio.to_thread(control.confirm_named_selection, brawler)
                message = "Brawler confirmed."
            elif action == "restart":
                await asyncio.to_thread(control.restart_game)
                message = "Game restart requested. The queue will resume from the lobby."
            elif action == "start":
                startup = await asyncio.to_thread(control.start)
                mentions = discord.AllowedMentions.none()
                if not startup.done():
                    await interaction.edit_original_response(
                        content=startup_pending(control), allowed_mentions=mentions
                    )
                result = asyncio.wrap_future(startup)
                if not result.done():
                    await asyncio.wait((result,), timeout=STARTUP_REPORT_TIMEOUT)
                if not result.done():
                    if stop and stop.is_set():
                        return
                    remaining = (interaction.expires_at - datetime.now(timezone.utc)).total_seconds()
                    if remaining <= 2:
                        return
                    try:
                        async with asyncio.timeout(remaining - 2):
                            await interaction.edit_original_response(
                                content=f"Alyp is still starting on {control.serial}. Use /alyp action:status for progress.",
                                allowed_mentions=mentions,
                            )
                            await asyncio.shield(result)
                    except TimeoutError:
                        return
                if stop and stop.is_set():
                    return
                message = result.result()
                await interaction.edit_original_response(content=message[:2000], allowed_mentions=mentions)
                return
            else:
                actions = {
                    "pause": lambda: control.pause(True),
                    "resume": lambda: control.pause(False),
                    "stop": control.stop,
                }
                if action in actions:
                    await asyncio.to_thread(actions[action])
                message = await asyncio.to_thread(control.bot_text)
        except COMMAND_ERRORS as exc:
            message = command_error(exc)
        await interaction.followup.send(
            message[:2000], ephemeral=True, allowed_mentions=discord.AllowedMentions.none()
        )

    async def managed():
        async with client:
            alerts = await asyncio.to_thread(configured_alerts, control, config)
            if stop.is_set():
                return
            connection = asyncio.create_task(client.start(token))
            stopping = asyncio.create_task(asyncio.to_thread(stop.wait))
            delivery = (
                asyncio.create_task(
                    notify_session(client, owner, alerts, config["report_alert"])
                )
                if alerts
                else None
            )
            try:
                await asyncio.wait({connection, stopping}, return_when=asyncio.FIRST_COMPLETED)
                if connection.done():
                    await connection
            finally:
                stop.set()
                jobs = (connection, stopping, delivery) if delivery else (connection, stopping)
                for job in jobs:
                    job.cancel()
                await asyncio.gather(*jobs, return_exceptions=True)

    try:
        if stop:
            asyncio.run(managed())
        else:
            client.run(token)
    except discord.LoginFailure as error:
        raise BotConnectionError("Discord rejected the bot token.") from error
    except discord.Forbidden as error:
        raise BotConnectionError("Discord denied access. Check the server ID and bot permissions.") from error
    finally:
        control.close()
