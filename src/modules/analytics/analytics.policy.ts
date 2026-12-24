// Monthly buckets are calendar months in Bangladesh, not rolling 30-day
// intervals. Current Bangladesh time is UTC+06:00; the window only spans
// the last twelve contemporary months.
export const TIME_ZONE = "Asia/Dhaka";
export const monthWindow = (now:Date,months:number) => {
  if(!Number.isInteger(months)||months<1||months>12||!Number.isFinite(now.getTime()))throw new Error("Invalid analytics window");
  const parts=new Intl.DateTimeFormat("en-US",{timeZone:TIME_ZONE,year:"numeric",month:"numeric"}).formatToParts(now);
  const year=Number(parts.find(p=>p.type==="year")?.value);
  const month=Number(parts.find(p=>p.type==="month")?.value);
  const labels=Array.from({length:months},(_,i)=>{
    const d=new Date(Date.UTC(year,month-months+i,1));
    return d.toISOString().slice(0,7);
  });
  const start=new Date(Date.UTC(year,month-months,1)-6*60*60*1000);
  return {labels,start,asOf:now};
};
export const safeInteger=(value:unknown):number=>{
  if(typeof value!=="number"||!Number.isSafeInteger(value)||value<0)throw new Error("Analytics total exceeds supported integer range");
  return value;
};
export const amount=(minor:unknown)=>safeInteger(minor)/100;
export const ORDER_STATES=["pending","confirmed","shipped","delivered","cancelled","refunded","other"] as const;
export const PAYMENT_STATES=["pending","paid","failed","refunded","other"] as const;
export const LISTING_STATES=["active","pending","sold","rejected","archived","other"] as const;
export const distribution=(labels:readonly string[],rows:{_id:string;count:number}[]|undefined)=>{
  const known=new Map<string,number>();
  for(const row of rows??[]){
    const state=labels.includes(row._id)?row._id:"other";
    known.set(state,safeInteger((known.get(state)??0)+safeInteger(row.count)));
  }
  return labels.map(status=>({status,count:known.get(status)??0}));
};
