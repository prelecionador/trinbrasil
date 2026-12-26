// Portal TRID: Planilhas e Drive. O Instagram permanece na sua API separada.
import { auth, noStore, responseError } from '../lib/common.js';
import { loadPosts,loadMenus,createPost,savePost,removePost,saveMenus,saveMenuImage,loadTheme,saveTheme,storageReady } from '../lib/site-store.js';
const clean=(v,max)=>String(v??'').trim().slice(0,max);
const validId=id=>typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id);
const slug=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9-]+/g,'-').replace(/^-|-$/g,'').slice(0,48);
const requireAuth=req=>auth(req.headers.get('x-trin-password'));
const fail=(e,status=400)=>noStore({ok:false,error:responseError(e)},status);
const missing=()=>noStore({ok:false,error:'Configure GOOGLE_SCRIPT_URL e TRIN_API_SECRET na Vercel.'},503);
function sanitizeMenu(m) {
  const id=slug(m.id||m.name);
  if(!id||id==='inicio'||id==='cor-portal'||!/^[a-z][a-z0-9-]*$/.test(id))throw new Error('ID de menu inválido.');
  const name=clean(m.name,42),title=clean(m.title,160);
  if(!name||!title)throw new Error('Preencha nome e título do menu.');
  return {id,name,title,subtitle:clean(m.subtitle,380),text:clean(m.text,12000)};
}
function parsePost(payload,previous={}) {
  const title=clean(payload.title,200);
  if(!title)throw new Error('O título é obrigatório.');
  const content=clean(payload.content,15000);
  // Não copie a legenda para Matéria ao apenas marcar/desmarcar destaque.
  const article = previous.article !== undefined && content === previous.content
    ? previous.article : content;
  return {
    ...previous,title,subtitle:clean(payload.subtitle,1200),
    content,article,
    caption:clean(payload.caption??previous.caption??'',2200),
    category:clean(payload.category,60)||'Notícias',
    author:clean(payload.author,100)||'Equipe TRID',
    tags:clean(payload.tags,350),featured:Boolean(payload.featured),
    updatedAt:new Date().toISOString(),
  };
}
function validateImage(image) {
  if(!image || image.mime!=='image/jpeg'||typeof image.base64!=='string')throw new Error('Envie uma imagem JPEG válida.');
  const data=image.base64.replace(/^data:image\/jpeg;base64,/, '');
  if(data.length>3.8*1024*1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw new Error('Imagem inválida ou muito grande (máximo aproximadamente 2,8 MB).');
  const bytes=Buffer.from(data,'base64');
  if(bytes.length>2.8*1024*1024||bytes.length<4||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw new Error('O arquivo não é JPEG ou excede o limite.');
  return {mime:'image/jpeg',base64:data};
}
const chunkSize=3*1024*1024;
const gifUrl=/^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/carousel-gifs\/[a-f0-9-]{36}\.gif$/i;
function displayMenus(menus){
  return menus.map(m=>{
    if(!m.id?.startsWith('carrossel-'))return m;
    try{
      const {gif}=JSON.parse(m.text);
      if(gifUrl.test(gif))return {...m,image:gif};
    }catch{}
    return m;
  });
}

// As partes ficam em armazenamento compartilhado entre invocações da Vercel.
async function carouselGif(payload){
  const {id,session,index,size,base64}=payload;
  if(!/^carrossel-[a-z0-9-]+$/.test(id)||!/^([a-f0-9]{8}-){1}[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(session))
    throw new Error('Sessão de GIF inválida.');
  if(!Number.isSafeInteger(size)||size<14||size>5*chunkSize)throw new Error('O GIF deve ter até 15 MB.');
  const count=Math.ceil(size/chunkSize);
  if(!Number.isInteger(index)||index<0||index>=count||typeof base64!=='string'||base64.length>4*1024*1024)
    throw new Error('Parte de GIF inválida.');
  const part=Buffer.from(base64,'base64');
  if(part.length!==Math.min(chunkSize,size-index*chunkSize)||part.toString('base64')!==base64)
    throw new Error('Parte de GIF incompleta.');
  const signature=b=>/^GIF8[79]a$/.test(b.toString('latin1',0,6))&&b.readUInt16LE(6)&&b.readUInt16LE(8);
  if(!index&&!signature(part))throw new Error('Arquivo GIF inválido.');
  const {put,del,head}=await import('@vercel/blob');
  const path=i=>'carousel-parts/'+session+'-'+i+'.bin';
  const options={access:'public',addRandomSuffix:false};
  if(index<count-1){
    await put(path(index),part,{...options,contentType:'application/octet-stream'});
    return noStore({ok:true});
  }
  const urls=[],parts=[];
  try{
    for(let i=0;i<index;i++){
      const info=await head(path(i));
      urls.push(info.url);
      if(info.size!==chunkSize)throw new Error('Parte de GIF inválida.');
      const res=await fetch(info.url,{redirect:'error',cache:'no-store'});
      if(!res.ok)throw new Error('Falha ao recuperar parte do GIF.');
      const bytes=Buffer.from(await res.arrayBuffer());
      if(bytes.length!==chunkSize)throw new Error('GIF incompleto.');
      parts.push(bytes);
    }
    const gif=Buffer.concat([...parts,part]);
    if(!signature(gif)||gif.at(-1)!==0x3b)throw new Error('GIF inválido ou incompleto.');
    const saved=await put('carousel-gifs/'+session+'.gif',gif,{...options,contentType:'image/gif'});
    if(!gifUrl.test(saved.url))throw new Error('URL do GIF inválida.');
    return noStore({ok:true,url:saved.url});
  }finally{
    if(urls.length)await del(urls).catch(()=>console.warn('Falha ao limpar partes temporárias do GIF.'));
  }
}
export async function GET(request) {
  if(!storageReady())return missing();
  try{
    const url=new URL(request.url);
    if(url.searchParams.get('resource')==='theme')return noStore({ok:true,theme:await loadTheme()});
    if(url.searchParams.get('resource')==='menus')return noStore({ok:true,menus:displayMenus(await loadMenus())});
    return noStore({ok:true,posts:await loadPosts()});
  }catch(e){return fail(e,502);}
}
export async function POST(request) {
  if(!requireAuth(request))return noStore({ok:false,error:'Senha incorreta.'},401);
  if(!storageReady())return missing();
  try {
    const payload=await request.json();
    if(payload.action==='carouselGif')return await carouselGif(payload);
    if(payload.action==='createPost'){
      if(payload.type!=='photo')throw new Error('O Google Apps Script configurado recebe apenas imagens no portal. Vídeos do Instagram continuam funcionando normalmente.');
      const posts=await loadPosts();
      const now=new Date().toISOString();
      const post=parsePost(payload,{createdAt:now,caption:clean(payload.content,2200)});
      if(post.featured&&posts.filter(p=>p.featured).length>=2)return fail('São permitidos no máximo dois destaques.',409);
      // Legenda e matéria ocupam colunas diferentes da aba ADMIN.
      // A matéria é opcional, mas quando fornecida já é salva na publicação inicial.
      post.article=clean(payload.article,15000);
      post.content=post.article || post.caption;
      const image=validateImage(payload.image);
      const created=await createPost(post,image);
      return noStore({ok:true,post:created},201);
    }
    if(payload.action==='setTheme'){
      const accent=clean(payload.accent,10);
      if(!/^#[0-9a-fA-F]{6}$/.test(accent))throw new Error('Cor hexadecimal inválida.');
      return noStore({ok:true,theme:await saveTheme(accent)});
    }
    if(payload.action==='saveMenus'){
      if(!Array.isArray(payload.menus)||payload.menus.length>30)throw new Error('Lista de menus inválida (limite: 30).');
      const menus=payload.menus.map(sanitizeMenu);
      if(new Set(menus.map(m=>m.id)).size!==menus.length)throw new Error('Existem menus repetidos.');
      return noStore({ok:true,menus:displayMenus(await saveMenus(menus))});
    }
    if(payload.action==='uploadMenuImage') {
      const id=slug(payload.id);
      if(!id)throw new Error('Menu inválido.');
      const imagem=validateImage(payload.image);
      return noStore({ok:true,menu:await saveMenuImage(id,imagem)});
    }
    return fail('Ação desconhecida.');
  }catch(e){return fail(e);}
}
export async function PUT(request) {
  if(!requireAuth(request))return noStore({ok:false,error:'Senha incorreta.'},401);
  if(!storageReady())return missing();
  try{
    const payload=await request.json();
    if(!validId(payload.id))throw new Error('Postagem inválida.');
    const posts=await loadPosts();
    const previous=posts.find(p=>p.id===payload.id);
    if(!previous)return fail('Postagem não encontrada.',404);
    const updated=parsePost(payload,previous);
    if(updated.featured&&!previous.featured&&posts.filter(p=>p.featured).length>=2)return fail('São permitidos no máximo dois destaques.',409);
    await savePost(updated);
    return noStore({ok:true,post:updated});
  }catch(e){return fail(e);}
}
export async function DELETE(request) {
  if(!requireAuth(request))return noStore({ok:false,error:'Senha incorreta.'},401);
  if(!storageReady())return missing();
  try{
    const payload=await request.json();
    if(!validId(payload.id))throw new Error('Postagem inválida.');
    const posts=await loadPosts();
    if(!posts.some(p=>p.id===payload.id))return fail('Postagem não encontrada.',404);
    await removePost(payload.id); // Apps Script: ADMIN -> Trash, Drive preservado
    return noStore({ok:true});
  }catch(e){return fail(e);}
}
