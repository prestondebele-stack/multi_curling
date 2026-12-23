import json,sys,numpy as np
rng=np.random.default_rng(1);out=sys.argv[1];rows=[]
for f in sys.argv[2:]: rows+=json.load(open(f))
X=np.array([r[0] for r in rows],float);y=np.array([r[1] for r in rows])+5
E=len(rows)//15;perm=rng.permutation(E);va=np.zeros(E,bool);va[perm[:E//8]]=1;m=np.repeat(va,15)
Xt,yt,Xv,yv=X[~m],y[~m],X[m],y[m];nf=X.shape[1];nh=28;K=11
P=[rng.normal(0,.25,(nh,nf)),np.zeros(nh),rng.normal(0,.1,(K,nh)),np.log(np.bincount(yt,minlength=K)+1.)]
def fw(P,X):
    a=X@P[0].T+P[1];h=np.maximum(a,0);z=h@P[2].T+P[3];z-=z.max(1,keepdims=True);p=np.exp(z);return h,p/p.sum(1,keepdims=True)
ce=lambda P,X,y:-np.log(fw(P,X)[1][np.arange(len(y)),y]+1e-12).mean()
M=[np.zeros_like(p) for p in P];V=[np.zeros_like(p) for p in P];best=9;t=0;bad=0
for ep in range(80):
    o=rng.permutation(len(yt));lr=3e-3*.96**ep
    for i in range(0,len(o),128):
        b=o[i:i+128];xb=Xt[b];h,p=fw(P,xb);p[np.arange(len(b)),yt[b]]-=1;p/=len(b)
        gh=(p@P[2])*(h>0);g=[gh.T@xb+1e-4*P[0],gh.sum(0),p.T@h+1e-4*P[2],p.sum(0)];t+=1
        for k in range(4):
            M[k]=.9*M[k]+.1*g[k];V[k]=.999*V[k]+.001*g[k]**2;P[k]=P[k]-lr*(M[k]/(1-.9**t))/(np.sqrt(V[k]/(1-.999**t))+1e-8)
    c=ce(P,Xv,yv)
    if c<best-1e-4: best=c;B=[p.copy() for p in P];bad=0
    else:
        bad+=1
        if bad>10: break
base=np.bincount(yt,minlength=K)/len(yt);left=np.round(Xv[:,27]*16)
print('ends',E,'val ce',round(best,4),'baseline',round(-np.log(base[yv]+1e-9).mean(),4))
p=fw(B,Xv)[1];k=np.arange(-5,6);print('corr pred/actual by stones left',{int(l):round(float(np.corrcoef(p[left==l]@k,yv[left==l]-5)[0,1]),2) for l in (15,10,6,4,2,1)})
r=lambda a:np.round(a,3).tolist();json.dump(dict(w1=r(B[0]),b1=r(B[1]),w2=r(B[2]),b2=r(B[3])),open(out,'w'),separators=(',',':'))
