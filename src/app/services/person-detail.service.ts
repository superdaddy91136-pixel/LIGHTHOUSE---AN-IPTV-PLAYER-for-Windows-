import { Injectable } from '@angular/core';
import { NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap';
import { Channel } from '../models/channel';
import { TmdbCreditCard } from '../models/tmdb';
import { PersonDetailComponent } from '../person-detail/person-detail.component';

export interface PersonSelectedWork {
  channel: Channel;
  isTv: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class PersonDetailService {
  private activeModalRef?: NgbModalRef;

  constructor(private modalService: NgbModal) {}

  public async openPersonDetail(person: TmdbCreditCard): Promise<PersonSelectedWork | undefined> {
    if (!person?.id) return undefined;

    if (this.activeModalRef) {
      this.activeModalRef.dismiss();
      this.activeModalRef = undefined;
    }

    const modalRef = this.modalService.open(PersonDetailComponent, {
      centered: true,
      scrollable: true,
      size: 'lg',
      windowClass: 'lh-person-modal',
      backdropClass: 'lh-person-modal-backdrop',
    });
    modalRef.componentInstance.person = person;
    this.activeModalRef = modalRef;

    try {
      const result = (await modalRef.result) as PersonSelectedWork | undefined;
      return result;
    } catch {
      return undefined;
    } finally {
      if (this.activeModalRef === modalRef) {
        this.activeModalRef = undefined;
      }
    }
  }
}
