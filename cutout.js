// Cuts the person out of a finished outfit picture. Usage: cutout.js <picture> <to.webp>
const sharp=require("sharp"),{removeBackground}=require("@imgly/background-removal-node");
(async()=>{const [,,from,to]=process.argv;const big=await sharp(from).png().toBuffer();
 const cut=Buffer.from(await (await removeBackground(new Blob([big],{type:"image/png"}),{model:"medium",output:{format:"image/png"}})).arrayBuffer());
 const {data,info}=await sharp(cut).ensureAlpha().raw().toBuffer({resolveWithObject:true});const W=info.width,H=info.height;
 // tighten the edge so no grey rim shows on colour
 for(let i=3;i<data.length;i+=4){const a=data[i]/255;data[i]=Math.round(255*Math.max(0,Math.min(1,(a-.25)/.7)))}
 // fill what the remover punched out of the shoes: any see-through spot near the floor that a 13px ball rolling round the outside can't reach
 {const src=await sharp(big).removeAlpha().raw().toBuffer(),R=6;let fy=0;for(let i=W*H-1;i>=0;i--)if(data[i*4+3]>128){fy=Math.floor(i/W);break}
 const top=fy-105,h=Math.min(H,fy+30)-top,solid=new Uint8Array(W*h),fat=new Uint8Array(W*h),out=new Uint8Array(W*h),near=new Uint8Array(W*h),ball=[];
 for(let y=-R;y<=R;y++)for(let x=-R;x<=R;x++)if(x*x+y*y<=R*R+2)ball.push([x,y]);
 const spread=(a,b)=>{for(let y=0;y<h;y++)for(let x=0;x<W;x++)if(a[y*W+x])for(const [u,v] of ball){const X=x+u,Y=y+v;if(X>=0&&Y>=0&&X<W&&Y<h)b[Y*W+X]=1}};
 for(let y=0;y<h;y++)for(let x=0;x<W;x++)solid[y*W+x]=data[((y+top)*W+x)*4+3]>150?1:0;
 spread(solid,fat);const st=[],go=(x,y)=>{const i=y*W+x;if(x<0||x>=W||y<0||y>=h||out[i]||fat[i])return;out[i]=1;st.push(i)};
 for(let x=0;x<W;x++){go(x,h-1);go(x,0)}for(let y=0;y<h;y++){go(0,y);go(W-1,y)}
 while(st.length){const i=st.pop(),x=i%W,y=(i-x)/W;go(x+1,y);go(x-1,y);go(x,y+1);go(x,y-1)}
 spread(out,near);
 for(let y=0;y<h;y++)for(let x=0;x<W;x++){const k=y*W+x,i=(y+top)*W+x;if(near[k]||data[i*4+3]>=250)continue;for(let c=0;c<3;c++)data[i*4+c]=src[i*3+c];data[i*4+3]=255}}
 let x0=W,x1=0,y0=H,y1=0;for(let y=0;y<H;y++)for(let x=0;x<W;x++)if(data[(y*W+x)*4+3]>40){if(x<x0)x0=x;if(x>x1)x1=x;if(y<y0)y0=y;if(y>y1)y1=y}
 await sharp(data,{raw:{width:W,height:H,channels:4}}).extract({left:x0,top:y0,width:x1-x0+1,height:y1-y0+1}).resize({height:1000}).webp({quality:88,alphaQuality:95}).toFile(to)})().catch(e=>{console.error(e.message);process.exit(1)});
