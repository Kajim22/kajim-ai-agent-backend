// Facebook OAuth connection runtime for AKEXA AI Bazar.
// Loaded before server.js; adds isolated OAuth routes without replacing existing Messenger routes.
const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const originalPost = express.application.post;
const originalGet = express.application.get;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const GRAPH = process.env.FB_GRAPH_VERSION || 'v26.0';
const FRONTEND_ORIGIN = process.env.AKEXA_FRONTEND_ORIGIN || 'https://ai-agent-builder-pro.onrender.com';

function esc(v) { return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function shell(title, body) {
  return '<!doctype html><html lang="bn"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + '</title><style>body{font:16px system-ui;background:#0b0b16;color:#eee;padding:24px}.card{max-width:560px;margin:8vh auto;background:#17172a;border:1px solid #343450;border-radius:16px;padding:24px}button,select{font:inherit;padding:12px;border-radius:9px;width:100%;margin-top:14px}button{background:#7654ef;color:white;border:0}p{color:#aaa;line-height:1.6}</style><div class="card">' + body + '</div></html>';
}
async function ensureTables() {
  await pool.query("CREATE TABLE IF NOT EXISTS facebook_oauth_states (state TEXT PRIMARY KEY,user_id UUID NOT NULL,agent_id TEXT NOT NULL,marketplace_agent_id UUID,subscription_id UUID,system_prompt TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query('ALTER TABLE facebook_oauth_states ADD COLUMN IF NOT EXISTS subscription_id UUID');
  await pool.query("CREATE TABLE IF NOT EXISTS facebook_oauth_sessions (session_id TEXT PRIMARY KEY,user_id UUID NOT NULL,agent_id TEXT NOT NULL,marketplace_agent_id UUID,subscription_id UUID,system_prompt TEXT NOT NULL,pages JSONB NOT NULL,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query('DELETE FROM facebook_oauth_sessions WHERE expires_at < NOW()');
}
async function authUser(req) {
  const header=String(req.headers.authorization || '');
  if(!header.startsWith('Bearer ')) return null;
  const url=process.env.SUPABASE_URL || 'https://yhspipyrgdcdfqqxxges.supabase.co';
  const key=process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || 'sb_publishable_IcyDHTLjyPPspvcgnYZZiw_q1lUn8QW';
  if(!key) return null;
  const r=await fetch(url+'/auth/v1/user',{headers:{apikey:key,Authorization:header}});
  if(!r.ok) return null;
  return r.json();
}
async function authorizeAgent(userId,agentId,marketplaceAgentId) {
  const owner=await pool.query('SELECT id FROM user_agents WHERE id=$1 AND owner_user_id=$2 LIMIT 1',[String(agentId),String(userId)]);
  if(owner.rows[0]) return {allowed:true,marketplaceAgentId:null,subscriptionId:null};
  const admin=await pool.query('SELECT user_id FROM platform_admins WHERE user_id=$1 LIMIT 1',[String(userId)]);
  if(admin.rows[0] && marketplaceAgentId) return {allowed:true,marketplaceAgentId:String(marketplaceAgentId),subscriptionId:null};
  if(!marketplaceAgentId) return {allowed:false};
  const r=await pool.query("SELECT s.id AS subscription_id,s.marketplace_agent_id FROM marketplace_subscriptions s WHERE s.buyer_user_id=$1 AND s.marketplace_agent_id=$2 AND (s.status IN ('active','free') OR (s.status='admin_granted' AND (s.access_expires_at IS NULL OR s.access_expires_at>NOW()))) ORDER BY s.created_at DESC LIMIT 1",[String(userId),String(marketplaceAgentId)]);
  return r.rows[0]?{allowed:true,marketplaceAgentId:String(r.rows[0].marketplace_agent_id),subscriptionId:r.rows[0].subscription_id}:{allowed:false};
}
async function graph(path,params,method) {
  const url=new URL('https://graph.facebook.com/'+GRAPH+'/'+path.replace(/^\/+/,''));
  const opts={method:method || 'GET',headers:{}};
  if(opts.method==='GET') for(const [k,v] of Object.entries(params || {})) url.searchParams.set(k,String(v));
  else {opts.headers['Content-Type']='application/x-www-form-urlencoded';opts.body=new URLSearchParams(params || {}).toString();}
  const r=await fetch(url,opts);const d=await r.json().catch(()=>({}));
  if(!r.ok || d.error) throw new Error(d?.error?.message || 'Meta Graph API request failed ('+r.status+')');
  return d;
}
function redirectUri() {
  const configured = String(process.env.FB_OAUTH_REDIRECT_URI || '').trim();
  const fallback = 'https://kajim-ai-agent-backend.onrender.com/facebook/oauth/callback';
  // The callback must land on the OAuth handler, never the protected API root.
  // Older Render configurations sometimes contain only the service origin.
  const target = configured || fallback;
  let url;
  try { url = new URL(target); } catch (_) { throw new Error('FB_OAUTH_REDIRECT_URI একটি বৈধ HTTPS callback URL হতে হবে।'); }
  if (url.protocol !== 'https:') throw new Error('FB_OAUTH_REDIRECT_URI অবশ্যই HTTPS হতে হবে।');
  if (!url.pathname || url.pathname === '/') url.pathname = '/facebook/oauth/callback';
  if (url.pathname.replace(/\\/+$/, '') !== '/facebook/oauth/callback') {
    throw new Error('FB_OAUTH_REDIRECT_URI অবশ্যই /facebook/oauth/callback route হতে হবে।');
  }
  url.search = '';
  url.hash = '';
  return url.toString();
}
function errorHtml(message) {
  return shell('Facebook connection failed','<h2>Facebook সংযোগ সম্পন্ন হয়নি</h2><p>'+esc(message)+'</p><p>এই উইন্ডো বন্ধ করে আবার চেষ্টা করুন।</p><button onclick="window.close()">বন্ধ করুন</button>');
}
function selectHtml(sessionId,pages) {
  const opts=pages.map(p=>'<option value="'+esc(p.id)+'">'+esc(p.name || ('Facebook Page '+p.id))+' — '+esc(p.id)+'</option>').join('');
  const sid=JSON.stringify(sessionId).replace(/</g,'\\u003c');
  const origin=JSON.stringify(FRONTEND_ORIGIN).replace(/</g,'\\u003c');
  const body='<h2>Facebook Page নির্বাচন করুন</h2><p>আপনার Facebook অ্যাকাউন্টে পাওয়া Page-গুলোর মধ্যে যে Page-টি এই Agent-এর সঙ্গে যুক্ত করতে চান সেটি নির্বাচন করুন।</p><select id="page">'+opts+'</select><button id="connect">এই Page যুক্ত করুন</button><p id="status"></p><script>const sessionId='+sid+';const origin='+origin+';document.getElementById("connect").onclick=async()=>{const b=document.getElementById("connect"),s=document.getElementById("status");b.disabled=true;s.textContent="সংযোগ করা হচ্ছে...";try{const r=await fetch("/facebook/oauth/complete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId,pageId:document.getElementById("page").value})});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.error||"Page সংযোগ ব্যর্থ");s.textContent="সফল! এই উইন্ডো বন্ধ করে AKEXA AI Bazar রিফ্রেশ করুন।";try{window.opener&&window.opener.postMessage({type:"AKEXA_FACEBOOK_OAUTH_DONE",success:true},origin)}catch(e){}setTimeout(()=>window.close(),1800)}catch(e){s.textContent=e.message;b.disabled=false}};</script>';
  return shell('Select Facebook Page',body);
}
express.application.post=function(path,...handlers) {
  if(path==='/facebook/oauth/start') return originalPost.call(this,path,async(req,res)=>{
    try {
      await ensureTables();const user=await authUser(req);
      if(!user?.id) return res.status(401).json({success:false,error:'Login required.'});
      const {agentId,marketplaceAgentId,systemPrompt}=req.body || {};
      if(!agentId) return res.status(400).json({success:false,error:'agentId প্রয়োজন।'});
      const access=await authorizeAgent(user.id,agentId,marketplaceAgentId || null);
      if(!access.allowed) return res.status(403).json({success:false,error:'এই Agent-এর সংযোগ অনুমোদিত নয়।'});
      const appId=String(process.env.FB_APP_ID || '').trim(),secret=String(process.env.FB_APP_SECRET || '').trim();
      if(!appId || !secret) return res.status(503).json({success:false,error:'Render-এ FB_APP_ID ও FB_APP_SECRET সেট করতে হবে।'});
      const state=crypto.randomBytes(32).toString('hex');
      await pool.query('INSERT INTO facebook_oauth_states(state,user_id,agent_id,marketplace_agent_id,subscription_id,system_prompt) VALUES($1,$2,$3,$4,$5,$6)',[state,String(user.id),String(agentId),access.marketplaceAgentId,access.subscriptionId,systemPrompt || 'তুমি একজন সহকারী।']);
      const url=new URL('https://www.facebook.com/'+GRAPH+'/dialog/oauth');
      url.searchParams.set('client_id',appId);url.searchParams.set('redirect_uri',redirectUri());url.searchParams.set('state',state);
      url.searchParams.set('response_type','code');
      // Facebook Login for Business: when configured, use Meta's saved configuration
      // instead of a legacy scope list. User-token configs use the SDK/manual flow
      // without forcing response_type=code; system-user configs require code.
      const configId=String(process.env.FB_LOGIN_CONFIG_ID || '').trim();
      const tokenMode=String(process.env.FB_LOGIN_TOKEN_MODE || 'user').trim().toLowerCase();
      if(configId) {
        url.searchParams.set('config_id',configId);
        if(tokenMode==='system_user') url.searchParams.set('response_type','code');
      } else {
        url.searchParams.set('scope','pages_show_list,pages_messaging,pages_manage_metadata');
      }
      return res.json({success:true,authUrl:url.toString()});
    } catch(err) {console.error('Facebook OAuth start error:',err.message);return res.status(500).json({success:false,error:err.message});}
  });
  if(path==='/facebook/oauth/complete') return originalPost.call(this,path,async(req,res)=>{
    try {
      await ensureTables();const {sessionId,pageId}=req.body || {};
      if(!sessionId || !pageId) return res.status(400).json({success:false,error:'OAuth session ও Page নির্বাচন প্রয়োজন।'});
      const q=await pool.query('SELECT * FROM facebook_oauth_sessions WHERE session_id=$1 AND expires_at>NOW() LIMIT 1',[String(sessionId)]);
      const s=q.rows[0];if(!s) return res.status(410).json({success:false,error:'OAuth session মেয়াদ শেষ। আবার Connect করুন।'});
      const pages=Array.isArray(s.pages)?s.pages:[];const page=pages.find(p=>String(p.id)===String(pageId));
      if(!page?.access_token) return res.status(403).json({success:false,error:'নির্বাচিত Page এই OAuth session-এর নয়।'});
      await graph(encodeURIComponent(String(pageId))+'/subscribed_apps',{access_token:page.access_token,subscribed_fields:'messages,messaging_postbacks,message_reads'},'POST');
      await pool.query('INSERT INTO facebook_pages(page_id,page_access_token,system_prompt,agent_id,customer_user_id,marketplace_agent_id,subscription_id) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(page_id) DO UPDATE SET page_access_token=EXCLUDED.page_access_token,system_prompt=EXCLUDED.system_prompt,agent_id=EXCLUDED.agent_id,customer_user_id=EXCLUDED.customer_user_id,marketplace_agent_id=EXCLUDED.marketplace_agent_id,subscription_id=EXCLUDED.subscription_id',[String(pageId),page.access_token,s.system_prompt,String(s.agent_id),String(s.user_id),s.marketplace_agent_id,s.subscription_id]);
      await pool.query('DELETE FROM facebook_oauth_sessions WHERE session_id=$1',[String(sessionId)]);
      return res.json({success:true,pageId:String(pageId),pageName:String(page.name || '')});
    } catch(err) {console.error('Facebook OAuth completion error:',err.message);return res.status(502).json({success:false,error:'Facebook Page যুক্ত করা যায়নি: '+err.message});}
  });
  return originalPost.call(this,path,...handlers);
};
express.application.get=function(path,...handlers) {
  if(path==='/facebook/oauth/callback') return originalGet.call(this,path,async(req,res)=>{
    try {
      await ensureTables();if(req.query.error) throw new Error(req.query.error_description || req.query.error);
      const code=String(req.query.code || ''),state=String(req.query.state || '');
      if(!code || !state) throw new Error('Meta থেকে OAuth code/state পাওয়া যায়নি।');
      const q=await pool.query("DELETE FROM facebook_oauth_states WHERE state=$1 AND created_at>NOW()-INTERVAL '10 minutes' RETURNING *",[state]);
      const saved=q.rows[0];if(!saved) throw new Error('OAuth state অবৈধ বা মেয়াদ শেষ। আবার Connect করুন।');
      const appId=String(process.env.FB_APP_ID || '').trim(),secret=String(process.env.FB_APP_SECRET || '').trim();
      const tokenData=await graph('oauth/access_token',{client_id:appId,client_secret:secret,redirect_uri:redirectUri(),code});
      if(!tokenData.access_token) throw new Error('Meta User Access Token দেয়নি।');
      const list=await graph('me/accounts',{fields:'id,name,access_token,tasks',access_token:tokenData.access_token});
      const pages=Array.isArray(list.data)?list.data.filter(p=>p.id && p.access_token):[];
      if(!pages.length) throw new Error('এই Facebook অ্যাকাউন্টে কোনো পরিচালনাযোগ্য Page পাওয়া যায়নি। Page access ও permissions যাচাই করুন।');
      const sessionId=crypto.randomBytes(32).toString('hex');
      await pool.query("INSERT INTO facebook_oauth_sessions(session_id,user_id,agent_id,marketplace_agent_id,subscription_id,system_prompt,pages,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,NOW()+INTERVAL '10 minutes')",[sessionId,String(saved.user_id),String(saved.agent_id),saved.marketplace_agent_id,saved.subscription_id,String(saved.system_prompt || 'তুমি একজন সহকারী।'),JSON.stringify(pages)]);
      return res.type('html').send(selectHtml(sessionId,pages));
    } catch(err) {console.error('Facebook OAuth callback error:',err.message);return res.status(400).type('html').send(errorHtml(err.message));}
  });
  return originalGet.call(this,path,...handlers);
};
console.log('✓ Facebook OAuth connection runtime ready');
