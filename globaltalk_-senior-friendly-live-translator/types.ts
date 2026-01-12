
export interface Transcription {
  role: 'user' | 'model';
  text: string;
  lang: 'ko' | 'en';
}

export enum SessionState {
  IDLE = 'IDLE',
  CONNECTING = 'CONNECTING',
  ACTIVE = 'ACTIVE',
  ERROR = 'ERROR'
}

export enum SpeakerRole {
  ME = 'ME', // Korean
  OTHER = 'OTHER' // English
}
