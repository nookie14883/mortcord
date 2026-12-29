// Use the byte APIs when available. Keep the same wire format on older WebView2.
const urlRead = {alphabet:'base64url'}
const urlWrite = {alphabet:'base64url',omitPadding:true}

export function base64(bytes,url=false) {
  if(typeof bytes.toBase64==='function') return bytes.toBase64(url ? urlWrite : undefined)
  let binary=''
  for(let i=0;i<bytes.length;i+=8192)
    binary+=String.fromCharCode(...bytes.subarray(i,i+8192))
  const value=btoa(binary)
  return url ? value.replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'') : value
}

export function unbase64(value,url=false) {
  if(typeof Uint8Array.fromBase64==='function')
    return Uint8Array.fromBase64(value,url ? urlRead : undefined)
  const binary=atob(url ? value.replaceAll('-','+').replaceAll('_','/') : value)
  const bytes=new Uint8Array(binary.length)
  for(let i=0;i<bytes.length;i++) bytes[i]=binary.charCodeAt(i)
  return bytes
}

export function packet64(header,payload) {
  const bytes=new Uint8Array(header.length+payload.byteLength)
  bytes.set(header)
  bytes.set(new Uint8Array(payload),header.length)
  return base64(bytes)
}
