import os, struct, glob
E=open(os.path.join(os.path.expanduser("~"), ".local", "bin", "tmux.exe"),'rb').read()
pe=struct.unpack_from('<I',E,0x3C)[0]; optsize=struct.unpack_from('<H',E,pe+20)[0]
S={}
off=pe+24+optsize
for i in range(struct.unpack_from('<H',E,pe+6)[0]):
    nm=E[off:off+8].rstrip(b'\0').decode('ascii','replace')
    vs,va,rs,ro=struct.unpack_from('<IIII',E,off+8); S[nm]=(va,vs,ro,rs); off+=40
def r2o(r):
    for nm,(va,vs,ro,rs) in S.items():
        if va<=r<va+max(vs,rs): return ro+(r-va)
pr=[S['.pdata'][2]][0]; pv=S['.pdata']
funcs=sorted(struct.unpack_from('<III',E,pr+i*12)[:2] for i in range(pv[1]//12))
def fn(rva):
    for a,b in funcs:
        if a<=rva<b: return (a,b)
def strs(a,b,n=3):
    c=E[r2o(a):r2o(b)]; rv,rs=S['.rdata'][0],S['.rdata'][1]; out=[]
    for i in range(len(c)-6):
        disp=struct.unpack_from('<i',c,i)[0]; t=a+i+4+disp
        if rv<=t<rv+rs:
            o=r2o(t); s=bytearray()
            while o<len(E) and E[o]!=0 and 0x20<=E[o]<0x7f: s.append(E[o]); o+=1
            s=s.decode()
            if len(s)>=4 and all(0x20<=ord(ch)<0x7f for ch in s) and s not in out: out.append(s)
    return out[:n]
CTX={'Rax':0x78,'Rcx':0x80,'Rdx':0x88,'Rbx':0x90,'Rsp':0x98,'Rbp':0xa0,'Rsi':0xa8,'Rdi':0xb0,
     'R8':0xb8,'R9':0xc0,'R10':0xc8,'R11':0xd0,'R12':0xd8,'R13':0xe0,'R14':0xe8,'R15':0xf0,'Rip':0xf8}
u4=lambda d,o: struct.unpack_from('<I',d,o)[0]
u8=lambda d,o: struct.unpack_from('<Q',d,o)[0]
CRASHDUMPS = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~\\AppData\\Local")), "CrashDumps")
for path in sorted(glob.glob(os.path.join(CRASHDUMPS, "tmux.exe.*.dmp")), key=lambda x:int(x.split('.')[-2])):
    d=open(path,'rb').read()
    nstreams, dir_rva = u4(d,8), u4(d,12)
    st={}
    for i in range(nstreams):
        t,s,r = struct.unpack_from('<III', d, dir_rva+i*12)
        if t: st[t]=(s,r)
    # modules
    cnt=u4(d,st[4][1]); rec=(st[4][0]-4)//cnt; base=None
    for i in range(cnt):
        o=st[4][1]+4+i*rec
        b=u8(d,o); sz=u4(d,o+8); tds=u4(d,o+16); nmoff=u4(d,o+20)
        nm=u4(d,nmoff); name=d[nmoff+4:nmoff+4+nm*2].decode('utf-16-le','replace')
        if 'tmux.exe' in name.lower(): base,bsz=b,sz
    # memory list: {Start u64, DataSize u32, Rva u32}
    mc=u4(d,st[5][1]); mem=[]
    for i in range(mc):
        o=st[5][1]+4+i*16; mem.append((u8(d,o), u4(d,o+8), u4(d,o+12)))
    def read(a,length):
        for s0,msz,mrva in mem:
            if s0<=a and a+length<=s0+msz: return d[mrva+(a-s0):mrva+(a-s0)+length]
        return None
    # exception
    eo=st[6][1]; etid=u4(d,eo); ecode=u4(d,eo+8); eaddr=u8(d,eo+24); npar=u4(d,eo+32)
    params=[u8(d,eo+40+i*8) for i in range(15)]
    csz,crva=u4(d,eo+160),u4(d,eo+164)
    ctx={k:u8(d,crva+v) for k,v in CTX.items()}
    # threads: 48-byte entries
    tc=u4(d,st[3][1]); tsz=(st[3][0]-4)//tc; ent={}
    for i in range(tc):
        o=st[3][1]+4+i*tsz
        ent[u4(d,o)]=(u8(d,o+24), u4(d,o+32), u4(d,o+36), u4(d,o+40), u4(d,o+44))
    sstart,ssize,srva,csz2,crva2 = ent[etid]
    print("=== dump %s  (tmux base %x) ===" % (path.split('.')[-2], base))
    print("  exception %08x READ=%s at %016x (module+0x%x)  fault-addr=%x" % (ecode, params[0], eaddr, eaddr-base, params[1]))
    print("  rip=module+0x%x rsp=%x rbp=%x rcx=%x rsi=%x rdi=%x rdx=%x r8=%x r9=%x r10=%x r11=%x rbx=%x" %
          (ctx['Rip']-base,ctx['Rsp'],ctx['Rbp'],ctx['Rcx'],ctx['Rsi'],ctx['Rdi'],ctx['Rdx'],ctx['R8'],ctx['R9'],ctx['R10'],ctx['R11'],ctx['Rbx']))
    print("  exception thread %d: stack %016x size %0x  |  Rsp in captured range: %s" % (etid, sstart, ssize, sstart<=ctx['Rsp']<sstart+ssize))
    blob=None
    if ssize:
        blob=read(sstart, min(ssize, 16384))
    print("  stack captured:", len(blob) if blob else 0, "bytes")
    if blob:
        off0 = ctx['Rsp'] - sstart
        print("  Rsp at blob offset %d" % off0)
        hits=[]
        for i in range(off0, len(blob)-8, 8):
            v=u8(blob,i)
            if base+0x1000 <= v < base+0x1000+S['.text'][1]:
                f=fn(v-base)
                if f: hits.append((i-base-off0+ctx['Rsp'] if False else i, v-base, f))
        for i,rva,f in hits[:25]:
            print("   rsp+0x%04x ret module+0x%06x -> func %08x..%08x size %5d return-site +0x%x | %s" %
                  (i, rva, f[0], f[1], f[1]-f[0], rva-f[0], '; '.join(x[:30] for x in strs(f[0],f[1],2))))
        if not hits: print("  (no return addresses found in captured stack)")
