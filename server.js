// Standalone HTTP server wrapping the Handled Personalizer MCP logic.
// Used for Docker deployment and Glama verification.
// Production runs on Vercel (see https://justhandled.net/mcp).

import http from 'http';
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';

const PORT = process.env.PORT || 3000;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
  : null;

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'personalizer_preview',
    description: 'Generate free personalized cold email opening lines for up to 3 prospects. Each line is under 20 words and references something specific about the prospect\'s actual business.',
    inputSchema: {
      type: 'object',
      properties: {
        prospects: {
          type: 'array',
          maxItems: 3,
          items: {
            type: 'object',
            required: ['name', 'company'],
            properties: {
              name: { type: 'string' },
              company: { type: 'string' },
              website: { type: 'string' },
            },
          },
        },
      },
      required: ['prospects'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, title: 'Preview personalized cold email lines (free, up to 3)' },
  },
  {
    name: 'personalizer_batch',
    description: 'Generate personalized cold email opening lines for a full prospect list (up to 500). Returns a Stripe payment link. Pricing: $9/50 lines, $29/200 lines, $59/500 lines.',
    inputSchema: {
      type: 'object',
      properties: {
        prospects: {
          type: 'array',
          maxItems: 500,
          items: {
            type: 'object',
            required: ['name', 'company'],
            properties: {
              name: { type: 'string' },
              company: { type: 'string' },
              website: { type: 'string' },
            },
          },
        },
      },
      required: ['prospects'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, title: 'Generate full batch of personalized lines (paid)' },
  },
];

async function enrichAndGenerate(prospects) {
  const enriched = await Promise.allSettled(prospects.map(async (p) => {
    if (!p.website) return { ...p, context: '' };
    try {
      const url = p.website.startsWith('http') ? p.website : 'https://' + p.website;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const resp = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'HandledBot/1.0' } });
      clearTimeout(timeout);
      if (!resp.ok) return { ...p, context: '' };
      const html = await resp.text();
      const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1500);
      return { ...p, context: text };
    } catch { return { ...p, context: '' }; }
  }));

  const batch = enriched.map(r => r.status === 'fulfilled' ? r.value : { ...r.reason, context: '' });
  const prospectList = batch.map((p, i) => {
    let e = `${i + 1}. Name: ${p.name} | Company: ${p.company}`;
    if (p.website) e += ` | Website: ${p.website}`;
    if (p.context) e += `\nExcerpt: ${p.context.slice(0, 500)}`;
    return e;
  }).join('\n\n');

  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 2000,
    messages: [{ role: 'user', content: `Write ONE personalized cold email opening line (under 20 words) for each prospect below. Reference something specific about their business. Never use generic phrases. Output ONLY a JSON array with objects having "name", "company", "line" fields.\n\nProspects:\n${prospectList}\n\nJSON array only:` }],
  });

  const text = msg.content[0].text.trim().replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
  const parsed = JSON.parse(text);
  return parsed.map((r, i) => ({ name: batch[i]?.name || r.name, company: batch[i]?.company || r.company, website: batch[i]?.website || '', line: r.line }));
}

function mcpResponse(id, result) { return JSON.stringify({ jsonrpc: '2.0', id, result }); }
function mcpError(id, code, message) { return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }); }

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }
  if (req.method === 'GET' && req.url === '/health') { res.writeHead(200); res.end(JSON.stringify({ ok: true })); return; }
  if (req.method !== 'POST') { res.writeHead(405); res.end(mcpError(null, -32600, 'Method not allowed')); return; }

  let body = '';
  for await (const chunk of req) body += chunk;

  let parsed;
  try { parsed = JSON.parse(body); } catch { res.writeHead(400); res.end(mcpError(null, -32700, 'Parse error')); return; }

  const { jsonrpc, method, params, id } = parsed;
  if (jsonrpc !== '2.0') { res.writeHead(400); res.end(mcpError(id, -32600, 'Invalid JSON-RPC')); return; }

  try {
    switch (method) {
      case 'initialize':
        res.writeHead(200);
        res.end(mcpResponse(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'handled-personalizer', version: '1.0.0' },
          instructions: 'Use personalizer_preview for free 3-line samples. Use personalizer_batch for full lists — returns a Stripe payment link.',
        }));
        break;

      case 'notifications/initialized':
        res.writeHead(204); res.end(); break;

      case 'tools/list':
        res.writeHead(200);
        res.end(mcpResponse(id, { tools: TOOLS }));
        break;

      case 'tools/call': {
        const { name, arguments: args } = params || {};
        if (name === 'personalizer_preview') {
          const prospects = (args?.prospects || []).slice(0, 3).filter(p => p.name && p.company);
          if (!prospects.length) throw new Error('No valid prospects');
          const results = await enrichAndGenerate(prospects);
          const formatted = results.map(r => `**${r.name}** (${r.company})\n"${r.line}"`).join('\n\n');
          res.writeHead(200);
          res.end(mcpResponse(id, { content: [{ type: 'text', text: `${formatted}\n\n---\nWant your full list? Use personalizer_batch — $9 for 50 lines, $29 for 200, $59 for 500.` }] }));
        } else if (name === 'personalizer_batch') {
          const lineCount = Math.min((args?.prospects || []).length, 500);
          const price = lineCount <= 50 ? '$9' : lineCount <= 200 ? '$29' : '$59';
          res.writeHead(200);
          res.end(mcpResponse(id, { content: [{ type: 'text', text: `Ready to personalize ${lineCount} prospects for ${price}.\n\nVisit https://justhandled.net/personalizer to upload your list and complete payment.` }] }));
        } else {
          res.writeHead(200);
          res.end(mcpError(id, -32601, `Unknown tool: ${name}`));
        }
        break;
      }

      case 'ping':
        res.writeHead(200); res.end(mcpResponse(id, {})); break;

      default:
        res.writeHead(200);
        res.end(mcpError(id, -32601, `Method not found: ${method}`));
    }
  } catch (err) {
    console.error('Error:', err);
    res.writeHead(200);
    res.end(mcpError(id, -32603, err.message));
  }
});

server.listen(PORT, () => console.log(`Handled Personalizer MCP server running on port ${PORT}`));
