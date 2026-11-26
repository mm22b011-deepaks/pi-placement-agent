"""Exercise the actual stdio server using the locally installed MCP client SDK."""
import asyncio
import json
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    server = Path(__file__).resolve().parents[1] / 'server.mjs'
    params = StdioServerParameters(command='/opt/node/bin/node', args=['--no-warnings', str(server)])
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            result = await session.initialize()
            assert result.model_dump(by_alias=True)['serverInfo']['name'] == 'whatsapp-placements'
            tools = (await session.list_tools()).tools
            assert len(tools) == 8
            assert all(t.model_dump(by_alias=True)['annotations']['readOnlyHint'] for t in tools if t.name != 'request_history_resync')
            for tool in ['placement_status', 'list_placement_groups', 'list_placement_invites']:
                response = await session.call_tool(tool, {})
                assert not response.model_dump(by_alias=True)['isError'], response
                json.loads(response.content[0].text)
            for args in [{'jid': '999999999@g.us'}, {'jid': '123@s.whatsapp.net'}, {'jid': '1@g.us', 'limit': -1}]:
                response = await session.call_tool('read_placement_messages', args)
                assert response.model_dump(by_alias=True)['isError'], response
            print('MCP SDK: initialize, 8 tools, status/groups/invites, and denied out-of-scope/invalid reads passed.')


if __name__ == '__main__':
    asyncio.run(main())
