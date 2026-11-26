"""Exercise the tracker stdio server through the installed MCP client SDK (uses a throwaway DB)."""
import asyncio, json, os, tempfile
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    server = Path(__file__).resolve().parents[1] / 'server.mjs'
    with tempfile.TemporaryDirectory() as d:
        env = {**os.environ, 'PLACEMENT_TRACKER_DB': str(Path(d) / 't.db')}
        params = StdioServerParameters(command='/opt/node/bin/node', args=['--no-warnings', str(server)], env=env)
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as s:
                info = await s.initialize()
                assert info.model_dump(by_alias=True)['serverInfo']['name'] == 'placement-tracker'
                tools = {t.name for t in (await s.list_tools()).tools}
                assert len(tools) == 22, tools
                r = await s.call_tool('upsert_opportunity', {'company': 'Smoke Co', 'role': 'Analyst', 'deadline': '2030-01-01 12:00', 'form_kind': 'external', 'source': 'smoke'})
                assert not r.is_error, r
                r = await s.call_tool('pending_forms', {'detail': True})
                assert json.loads(r.content[0].text)['items'][0]['company'] == 'Smoke Co'
                r = await s.call_tool('closing', {'sql': 1})
                assert not r.is_error, r          # unknown arguments are dropped (weak models), not bounced
                r = await s.call_tool('mark_opportunity', {'ref': 'E1', 'status': 'bogus'})
                assert r.is_error
        assert (Path(d) / 't.db').exists()
    print('tracker MCP SDK smoke passed (22 tools, write/read/invalid args, isolated DB).')

asyncio.run(main())
