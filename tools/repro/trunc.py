import os, struct, glob
def parse(path):
    d=open(path,'rb').read()
    ns,dr=struct.unpack_from('<II',d,8); st={}
    for i in range(ns):
        t,s,r=struct.unpack_from('<III',d,dr+i*12)
        if t: st[t]=(s,r)
    u4=lambda dd,o: struct.unpack_from("<I",d,o)[0]; u8=lambda dd,o: struct.unpack_from("<Q",d,o)[0]
    cnt=u4(d,st[4][1]); rec=(st[4][0]-4)//cnt; base=None
    for i in range(cnt):
        o=st[4][1]+4+i*rec
        b=u8(d,o); nmoff=u4(d,o+20); nm=u4(d,nmoff)
        if 'tmux.exe' in d[nmoff+4:nmoff+4+nm*2].decode('utf-16-le','replace').lower(): base=b
    mc=u4(d,st[5][1]); mem=[]
    for i in range(mc):
        o=st[5][1]+4+i*16; mem.append((u8(d,o),u4(d,o+8),u4(d,o+12)))
    eo=st[6][1]; etid=u4(d,eo); csz,crva=u4(d,eo+160),u4(d,eo+164)
    R=lambda off: u8(d,crva+off)
    rcx,rbx,rsp=R(0x80),R(0x90),R(0x98)
    # thread list -> stack range
    tc=u4(d,st[3][1]); tsz=(st[3][0]-4)//tc; ssz=srva=sstart=None
    for i in range(tc):
        o=st[3][1]+4+i*tsz
        if u4(d,o)==etid: sstart,srva,ssize=u8(d,o+24),u4(d,o+36),u4(d,o+40)
    def read(a,n):
        for s0,msz,mrva in mem:
            if s0<=a and a+n<=s0+msz: return d[mrva+(a-s0):mrva+(a-s0)+n]
        return None
    mapped=any(s0<=rcx<s0+msz for s0,msz,mrva in mem)
    blob=read(sstart,min(ssize,16384)) or b''
    # (1) is rcx present as a zero-extended 64-bit value on the stack?  (32-bit store of a pointer)
    z=struct.pack('<Q',rcx); hits=[]; off=0
    while True:
        off=blob.find(z,off)
        if off<0: break
        hits.append(rsp+off); off+=8
    # (2) full 64-bit pointers in the stack whose low 32 bits == rcx
    parts=[]
    for i in range(0,len(blob)-8,8):
        v=u8(d,0)  # placeholder
    blob8=[struct.unpack_from('<Q',blob,i)[0] for i in range(0,len(blob)-7,8)]
    parts=[(rsp+i,v) for i,v in enumerate(blob8) if (v&0xFFFFFFFF)==rcx and v>0xFFFFFFFF]
    # (3) same in captured heap memory
    heapparts=[]
    for s0,msz,mrva in mem:
        b=d[mrva:mrva+msz]
        for i in range(0,len(b)-7,8):
            v=struct.unpack_from('<Q',b,i)[0]
            if (v&0xFFFFFFFF)==rcx and v>0xFFFFFFFF: heapparts.append((s0+i,v))
    print("=== %s pid=%s" % (path.split('.')[-2], path.split('.')[-2]))
    print("   rcx=%016x rbx=%016x  rcx in a captured memory region: %s" % (rcx,rbx,mapped))
    print("   zero-extended rcx found on stack at: %s" % ([hex(h) for h in hits[:6]] or 'nowhere'))
    print("   64-bit stack values with low32 == rcx: %s" % [(hex(a),hex(v)) for a,v in parts[:6]])
    print("   64-bit heap values with low32 == rcx: %s  (first 6)" % [(hex(a),hex(v)) for a,v in heapparts[:6]])
CRASHDUMPS = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~\\AppData\\Local")), "CrashDumps")
for p in sorted(glob.glob(os.path.join(CRASHDUMPS, "tmux.exe.*.dmp"))):
    if p.endswith('31728.dmp'): continue
    parse(p)
