export interface Trip {generationStatus?:'queued'|'running'|'ready'|'error'|'needs_input';generationError?:string|null;itinerary?:{day:number;title:string;description:string}[];pricingNote?:string;payment?:{id:string;status:string;confirmationUrl?:string}|null; id:string; title:string; destination:string; request:string; date:string; people:number; stage:'draft'|'ready'|'agreed'|'paid'|'canceled'; progress:number; archived:boolean; past:boolean; total:number; amount:number; version:number; messages:{role:'user'|'guide';text:string}[]; }
export interface User {id?:string;name:string;email:string; interests:string[]}
export interface Preferences {theme:'light'|'dark'|'system';motion:boolean;notifications:boolean;emailNotifications:boolean;publicPreferences:boolean}
export interface Favorite {id:string;title:string;region:string;image:string;price:number}
export interface Notice {id:string;title:string;body:string;tripId?:string;read:boolean}
