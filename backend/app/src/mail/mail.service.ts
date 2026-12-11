import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

@Injectable()
export class MailService {
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(private readonly config: ConfigService) {

    
    this.from = this.config.getOrThrow<string>('SMTP_FROM');

    const username = this.config.get<string>('SMTP_USER');
    const password = this.config.get<string>('SMTP_PASSWORD');

    this.transporter = nodemailer.createTransport({
      host: this.config.getOrThrow<string>('SMTP_HOST'),
      port: Number(this.config.getOrThrow<string>('SMTP_PORT')),
      secure: this.config.get<string>('SMTP_SECURE') === 'true',
      requireTLS:
        this.config.get<string>('SMTP_REQUIRE_TLS') === 'true',

      ...(username && password
        ? {
            auth: {
              user: username,
              pass: password,
            },
          }
        : {}),
    });
  }

  async sendMail(
    to: string,
    subject: string,
    text: string,
  ): Promise<void> {

    await this.transporter.sendMail({
      from: this.from,
      to,
      subject,
      text,
    });
  }

  async verifyConnection(): Promise<void> {
    await this.transporter.verify();
  }
}